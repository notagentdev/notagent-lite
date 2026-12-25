import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	type AuthProvider,
	type CallToolResult,
	McpAuthRequiredError,
	McpClient,
	type McpFetch,
	McpHttpError,
	type McpRequestOptions,
	McpSessionExpiredError,
	type McpTransport,
	PipeTransport,
	StreamableHttpTransport,
	type Tool,
} from "@earendil-works/pi-mcp";
import {
	McpOAuthAuthorizationRequiredError,
	type OAuthChallenge,
	parseWwwAuthenticate,
} from "@earendil-works/pi-mcp/oauth";
import { APP_NAME, ConfigValueResolver, expandHome, isRecord, VERSION } from "../config/index.ts";
import type { ElicitationAnswer, ElicitationRequest } from "../extensions/index.ts";
import { type OwnedStdioProcess, spawnOwnedStdio } from "../process/index.ts";
import type { McpServerEntry } from "./config.ts";
import { readElicitation } from "./elicitation.ts";
import { inheritedMcpEnvironment } from "./environment.ts";
import type { createMcpLog } from "./log.ts";
import { isCredentialHeader, secureFetch, untilAborted } from "./network.ts";
import {
	createMcpAuthProvider,
	type McpOAuthCredentialStore,
	type McpSignInPrompt,
	resolveOAuthSettings,
	signInMcpServer,
	usesOAuth,
} from "./oauth.ts";

export { createMcpLog } from "./log.ts";
export { McpOAuthCredentialStore } from "./oauth.ts";

export type McpCredentialEnvironment =
	| readonly string[]
	| ((signal: AbortSignal) => readonly string[] | Promise<readonly string[]>);
export type McpTransportFactory = (entry: McpServerEntry, signal: AbortSignal) => McpTransport | Promise<McpTransport>;
export const MAX_SERVER_TOOLS = 128;
export const MAX_TOOL_DESCRIPTION = 1024;
const REFRESH_INTERVAL_MS = 250;

type State = "disabled" | "disconnected" | "connecting" | "connected" | "needs-auth" | "failed";
interface LiveConnection {
	client: McpClient;
	signal: AbortSignal;
	close(): Promise<void>;
}
interface ConnectionOptions {
	entry: McpServerEntry;
	cwd: string;
	credentials: McpOAuthCredentialStore;
	log: ReturnType<typeof createMcpLog>;
	change?: (connection: McpServerConnection) => void;
	providerToken?: (provider: string) => Promise<string | undefined>;
	createTransport?: McpTransportFactory;
	fetch?: McpFetch;
	startTimeoutMs?: number;
	credentialEnvironment?: McpCredentialEnvironment;
	elicitation?: McpElicitation;
}

/** Answers requests of a server for input from the user. */
export interface McpElicitation {
	/** Whether somebody can answer. Servers learn it when they connect. */
	available(): boolean;
	answer(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationAnswer>;
	completed(server: string): void;
}

/** A time limit that stands still while the server waits for the user. */
class Deadline {
	readonly #controller = new AbortController();
	#timer?: NodeJS.Timeout;
	#left: number;
	#since = 0;
	readonly signal = this.#controller.signal;

	constructor(ms: number) {
		this.#left = ms;
		this.resume();
	}

	resume(): void {
		clearTimeout(this.#timer);
		this.#since = performance.now();
		this.#timer = setTimeout(() => {
			this.#controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		}, this.#left);
		this.#timer.unref();
	}

	pause(): void {
		clearTimeout(this.#timer);
		this.#left = Math.max(0, this.#left - (performance.now() - this.#since));
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function transient(error: unknown): boolean {
	return (
		error instanceof TypeError ||
		(error instanceof McpHttpError &&
			(error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501)))
	);
}

function referencesSecret(value: string): boolean {
	return (
		value.startsWith("!") ||
		[...value.matchAll(/\$([$!])|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)].some(
			(match) => match[2] !== undefined || match[3] !== undefined,
		)
	);
}

function listedTool(value: unknown): value is Tool {
	return isRecord(value) && typeof value.name === "string" && isRecord(value.inputSchema);
}

async function listTools(client: McpClient, signal: AbortSignal) {
	const tools = new Map<string, Tool>();
	const seen = new Set<string>();
	let cursor: string | undefined;
	let omitted = false;
	if (!client.serverCapabilities?.tools) return { tools, omitted };
	do {
		const page = await client.request("tools/list", cursor ? { cursor } : undefined, { signal });
		if (!isRecord(page) || !Array.isArray(page.tools)) throw new Error("Invalid MCP tools/list response");
		for (const value of page.tools) {
			if (!listedTool(value)) throw new Error("Invalid MCP tool definition");
			if (tools.has(value.name)) continue;
			if (tools.size >= MAX_SERVER_TOOLS) {
				omitted = true;
				break;
			}
			tools.set(value.name, value);
		}
		const next = page.nextCursor;
		if (next != null && typeof next !== "string") throw new Error("Invalid MCP tools/list cursor");
		cursor = next || undefined;
		if (cursor && (seen.has(cursor) || seen.size >= MAX_SERVER_TOOLS))
			throw new Error("MCP tool pagination did not finish");
		if (cursor) seen.add(cursor);
	} while (cursor && !omitted);
	return { tools, omitted };
}

export class McpServerConnection {
	readonly entry: McpServerEntry;
	readonly timeoutMs: number;
	readonly #options: ConnectionOptions;
	readonly #lifetime = new AbortController();
	readonly #resolver: ConfigValueResolver;
	#live?: LiveConnection;
	#opening?: Promise<McpClient>;
	#refresh?: Promise<void>;
	#refreshRequested = false;
	#refreshAfter = 0;
	#challenge?: OAuthChallenge;
	#stderr?: PipeTransport;
	#cleanup?: Promise<void>;
	readonly #deadlines = new Set<Deadline>();
	#dialogs = 0;
	#secrets = new Set<string>();
	state: State;
	error?: string;
	notice?: string;
	shortened = 0;
	tools = new Map<string, Tool>();
	omitted = false;

	constructor(options: ConnectionOptions) {
		this.#options = options;
		this.entry = options.entry;
		this.timeoutMs = Math.max(1, Math.floor((this.entry.config.timeout ?? 60) * 1000));
		this.state = this.entry.config.enabled === false ? "disabled" : "disconnected";
		this.#resolver = new ConfigValueResolver({ cwd: options.cwd });
	}

	get stderr() {
		return this.#stderr ? this.redact(this.#stderr.stderr).trim() : undefined;
	}
	get resources() {
		return this.#live?.client.serverCapabilities?.resources !== undefined;
	}
	get instructions() {
		return this.#live?.client.instructions;
	}
	get oauthUrl() {
		const config = this.entry.config;
		return "url" in config && usesOAuth(config) ? new URL(config.url).href : undefined;
	}

	private markSecret(value: string) {
		if (value.length < 8) return;
		this.#secrets.add(value);
		if (this.#secrets.size > 48) {
			const oldest = this.#secrets.values().next().value;
			if (oldest !== undefined) this.#secrets.delete(oldest);
		}
	}

	private redact(message: string) {
		for (const secret of this.#secrets) {
			const encoded = JSON.stringify(secret).slice(1, -1);
			message = message.replaceAll(secret, "[redacted]").replaceAll(encoded, "[redacted]");
		}
		return message;
	}

	private log(event: string, value: unknown) {
		const params = event === "server" && isRecord(value) ? value : { data: value };
		const { level, logger, data } = params;
		const message = typeof data === "string" ? data : (JSON.stringify(data) ?? String(data));
		this.#options.log.write(
			this.entry.name,
			event,
			{
				level: typeof level === "string" ? this.redact(level) : undefined,
				logger: typeof logger === "string" ? this.redact(logger) : undefined,
				message: this.redact(message),
			},
			(error) => {
				this.notice = `Could not write MCP log: ${this.redact(errorMessage(error))}`;
				this.changed();
			},
		);
	}

	private changed() {
		if (!this.#lifetime.signal.aborted) this.#options.change?.(this);
	}

	private async resolveValue(value: string, signal: AbortSignal) {
		if (!value.startsWith("!")) {
			return this.#resolver.resolve(value, signal, undefined, async (name) => {
				const referenced = Object.hasOwn(process.env, name) ? process.env[name] : undefined;
				if (referenced) this.markSecret(referenced);
				return referenced;
			});
		}
		const inherited = await this.inheritedEnvironment(signal);
		const filtered = Object.fromEntries(
			Object.keys(process.env)
				.filter((name) => !Object.hasOwn(inherited, name))
				.map((name) => [name, undefined]),
		);
		return this.#resolver.resolve(value, signal, filtered);
	}

	private async inheritedEnvironment(signal: AbortSignal) {
		const source = this.#options.credentialEnvironment;
		const names = typeof source === "function" ? await source(signal) : source;
		return names ? inheritedMcpEnvironment(process.env, names) : {};
	}

	private async resolved(values: Record<string, string>, signal: AbortSignal, headers = false) {
		return Object.fromEntries(
			await Promise.all(
				Object.entries(values).map(async ([name, value]) => {
					const resolved = await this.resolveValue(value, signal);
					if (resolved === undefined) throw new Error(`Could not resolve MCP setting "${name}"`);
					if (referencesSecret(value) || (headers && isCredentialHeader(name))) {
						this.markSecret(resolved);
						const token = /^(?:Bearer|Basic) (.+)$/i.exec(resolved)?.[1];
						if (token) this.markSecret(token);
					}
					return [name, resolved];
				}),
			),
		);
	}

	private oauthOptions(signal: AbortSignal) {
		const config = this.entry.config;
		const url = this.oauthUrl;
		if (!url || !("url" in config)) throw new Error(`MCP server "${this.entry.name}" does not use OAuth`);
		return {
			url,
			signal,
			store: this.#options.credentials.forServer(this.entry.name, url),
			settings: async (signal: AbortSignal) => {
				const settings = await resolveOAuthSettings(
					config,
					(value, signal) => this.resolveValue(value, signal),
					signal,
				);
				if (settings.clientSecret) this.markSecret(settings.clientSecret);
				return settings;
			},
			fetch: this.#options.fetch ?? fetch,
		};
	}

	signIn(prompt: McpSignInPrompt, signal: AbortSignal) {
		return signInMcpServer({
			...this.oauthOptions(AbortSignal.any([signal, this.#lifetime.signal])),
			prompt,
			challenge: this.#challenge,
		});
	}

	async signOut() {
		return this.oauthOptions(this.#lifetime.signal).store.remove();
	}

	private async transport(signal: AbortSignal, owner: AbortSignal) {
		const { entry, cwd, createTransport } = this.#options;
		if (createTransport) return { transport: await createTransport(entry, signal) };
		const { config } = entry;
		if ("url" in config) {
			const headers = await this.resolved(config.headers ?? {}, signal, true);
			let authProvider: AuthProvider | undefined;
			let settled: (() => Promise<void>) | undefined;
			if (config.auth) {
				const provider = config.auth.provider;
				authProvider = {
					token: async () => {
						const token = await this.#options.providerToken?.(provider);
						if (!token) throw new Error(`MCP server "${entry.name}" needs credentials for provider "${provider}"`);
						this.markSecret(token);
						return token;
					},
				};
			} else if (usesOAuth(config)) {
				const auth = createMcpAuthProvider(this.oauthOptions(owner), (challenge) => {
					this.#challenge = challenge;
				});
				settled = auth.settled;
				authProvider = {
					token: async () => {
						const token = await auth.token();
						if (token) this.markSecret(token);
						return token;
					},
					onUnauthorized: auth.onUnauthorized,
				};
			}
			return {
				transport: new StreamableHttpTransport({
					url: config.url,
					headers,
					authProvider,
					fetch: secureFetch(
						this.#options.fetch ?? fetch,
						undefined,
						false,
						this.timeoutMs,
						Object.entries(config.headers ?? {}).flatMap(([name, value]) => (referencesSecret(value) ? [name] : [])),
					),
				}),
				settled,
			};
		}
		const env = {
			...(await this.inheritedEnvironment(signal)),
			...(await this.resolved(config.env ?? {}, signal)),
		};
		let child: OwnedStdioProcess | undefined;
		const transport = new PipeTransport({
			maxStderrBytes: 8192,
			closeTimeoutMs: 100,
			open: async (handlers) => {
				const running = await spawnOwnedStdio(
					expandHome(config.command),
					(config.args ?? []).map((arg) => expandHome(arg)),
					{
						cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
						env,
						signal: owner,
						graceMs: 100,
						drainMs: 500,
					},
				);
				child = running;
				running.stdout.on("data", handlers.onStdout);
				running.stderr.on("data", handlers.onStderr);
				return {
					write: (data) => {
						running.stdin.write(data);
					},
					closeStdin: () => {
						running.stdin.end();
					},
					close: () => {
						void running.stop();
					},
					exited: running.done.then((outcome) => {
						if (outcome.kind === "spawn-error") throw outcome.error;
						return outcome;
					}),
				};
			},
		});
		this.#stderr = transport;
		return {
			transport,
			settled: async () => {
				const result = await child?.stop();
				if (result?.kind === "incomplete")
					throw result.terminationError ?? new Error("MCP process tree cleanup was incomplete");
			},
		};
	}

	private async connectOnce(startSignal: AbortSignal): Promise<McpClient> {
		const owner = new AbortController();
		const signal = AbortSignal.any([startSignal, owner.signal]);
		const config = this.entry.config;
		const { elicitation } = this.#options;
		const client = new McpClient({
			name: APP_NAME,
			version: VERSION,
			requestTimeoutMs: this.timeoutMs,
			...(elicitation?.available() ? { capabilities: { elicitation: { form: {}, url: {} } } } : {}),
			...("command" in config ? { roots: [{ uri: pathToFileURL(this.#options.cwd).href, name: "Workspace" }] } : {}),
		});
		let open: Awaited<ReturnType<McpServerConnection["transport"]>> | undefined;
		let closing: Promise<void> | undefined;
		const close = () => {
			closing ??= (async () => {
				const deadline = AbortSignal.timeout(2500);
				const results = await Promise.allSettled([
					untilAborted(client.close(), deadline),
					untilAborted(open?.settled?.() ?? Promise.resolve(), deadline),
				]);
				owner.abort();
				for (const result of results) {
					if (result.status === "rejected") this.log("cleanup", errorMessage(result.reason));
				}
			})();
			return closing;
		};
		const live = { client, close, signal: owner.signal };
		const transport = this.transport(signal, owner.signal);
		try {
			open = await untilAborted(transport, signal);
			client.onError((error) => {
				const message = this.redact(errorMessage(error));
				this.log("client", message);
				if (this.#live === live) {
					this.notice = `Transport diagnostic: ${message}`;
					this.changed();
				}
			});
			if (elicitation) {
				client.setRequestHandler("elicitation/create", (params, context) =>
					this.elicit(elicitation, params, AbortSignal.any([context.signal, owner.signal])),
				);
				client.onNotification("notifications/elicitation/complete", () => elicitation.completed(this.entry.name));
			}
			client.onNotification("notifications/message", (params) => this.log("server", params));
			client.onNotification("notifications/tools/list_changed", () => {
				this.#refreshRequested = true;
				if (this.#live === live) this.refresh(live);
			});
			client.onClose(() => {
				if (this.#live !== live) return;
				this.#live = undefined;
				this.state = "disconnected";
				this.notice = "Connection closed";
				this.#cleanup = close();
				this.changed();
			});
			await untilAborted(client.connect(open.transport), signal);
			this.#refreshRequested = false;
			this.#refreshAfter = 0;
			const catalogue = await untilAborted(listTools(client, signal), signal);
			if (client.connectionState !== "connected") throw new Error("MCP connection closed during startup");
			this.publishCatalogue(catalogue);
			this.#live = live;
			this.state = "connected";
			this.error = undefined;
			this.notice = undefined;
			if (this.#refreshRequested) this.refresh(live);
			this.changed();
			return client;
		} catch (error) {
			if (error instanceof McpAuthRequiredError) this.#challenge = parseWwwAuthenticate(error.wwwAuthenticate);
			owner.abort();
			if (!open) {
				void transport
					.then(async (late) => {
						await Promise.all([late.transport.close(), late.settled?.()]);
					})
					.catch((error) => this.log("transport", errorMessage(error)));
			}
			this.#cleanup = close();
			throw error;
		}
	}

	private async elicit(elicitation: McpElicitation, params: unknown, signal: AbortSignal): Promise<ElicitationAnswer> {
		const request = readElicitation(this.entry.name, params);
		if (this.#dialogs++ === 0) for (const deadline of this.#deadlines) deadline.pause();
		try {
			return await elicitation.answer(request, signal);
		} finally {
			if (--this.#dialogs === 0) for (const deadline of this.#deadlines) deadline.resume();
		}
	}

	private publishCatalogue(catalogue: Awaited<ReturnType<typeof listTools>>) {
		this.tools = catalogue.tools;
		this.omitted = catalogue.omitted;
		this.shortened = [...catalogue.tools.values()].filter(({ description, title, annotations }) => {
			const text = [description, title, annotations?.title].find((value) => typeof value === "string" && value.trim());
			return (text?.trim().length ?? 0) > MAX_TOOL_DESCRIPTION;
		}).length;
	}

	private refresh(live: LiveConnection) {
		if (this.#refresh) return;
		this.#refresh = (async () => {
			const lifetime = AbortSignal.any([this.#lifetime.signal, live.signal]);
			const wait = this.#refreshAfter - performance.now();
			if (wait > 0) await delay(wait, undefined, { signal: lifetime });
			if (this.#live !== live) return;
			this.#refreshRequested = false;
			const signal = AbortSignal.any([lifetime, AbortSignal.timeout(this.timeoutMs)]);
			try {
				const catalogue = await listTools(live.client, signal);
				if (this.#live !== live) return;
				this.publishCatalogue(catalogue);
				this.notice = "Server refreshed its tools";
				this.changed();
			} catch (error) {
				if (this.#live !== live || lifetime.aborted) return;
				this.notice = `Could not refresh tools: ${this.redact(errorMessage(error))}`;
				this.changed();
			} finally {
				if (this.#live === live) this.#refreshAfter = performance.now() + REFRESH_INTERVAL_MS;
			}
		})()
			.catch((error) => {
				if (!live.signal.aborted && !this.#lifetime.signal.aborted) this.log("refresh", errorMessage(error));
			})
			.finally(() => {
				this.#refresh = undefined;
				if (this.#refreshRequested && this.#live) this.refresh(this.#live);
			});
	}

	private needsAuthentication(error: unknown) {
		const config = this.entry.config;
		return (
			(this.oauthUrl || ("url" in config && config.auth)) &&
			(error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError)
		);
	}

	open(): Promise<McpClient> {
		this.#lifetime.signal.throwIfAborted();
		if (this.state === "disabled") return Promise.reject(new Error(`MCP server "${this.entry.name}" is disabled`));
		if (this.#live) return Promise.resolve(this.#live.client);
		if (this.#opening) return this.#opening;
		this.state = "connecting";
		this.changed();
		this.#opening = (async () => {
			const signal = AbortSignal.any([
				this.#lifetime.signal,
				AbortSignal.timeout(this.#options.startTimeoutMs ?? this.timeoutMs),
			]);
			await this.#cleanup;
			for (const wait of [250, 1000, undefined]) {
				signal.throwIfAborted();
				try {
					return await this.connectOnce(signal);
				} catch (error) {
					if (wait === undefined || !("url" in this.entry.config) || !transient(error)) throw error;
					await untilAborted(Promise.all([this.#cleanup, delay(wait, undefined, { signal })]), signal);
				}
			}
			throw new Error("MCP connection attempts exhausted");
		})()
			.catch((error) => {
				this.state = this.needsAuthentication(error) ? "needs-auth" : "failed";
				this.error = this.redact(errorMessage(error));
				this.log("startup", this.error);
				this.changed();
				throw new Error(this.error, { cause: error });
			})
			.finally(() => {
				this.#opening = undefined;
			});
		return this.#opening;
	}

	async reconnect() {
		await this.retire();
		return this.open();
	}

	private async retire(client?: McpClient) {
		const live = this.#live;
		if (!live || (client && client !== live.client)) {
			await this.#cleanup;
			return;
		}
		this.#live = undefined;
		this.state = "disconnected";
		this.#cleanup = live.close();
		await this.#cleanup;
	}

	async withClient<T>(
		operation: (client: McpClient, options: McpRequestOptions) => Promise<T>,
		options: McpRequestOptions,
		toolCall = false,
	): Promise<T> {
		const deadline = new Deadline(options.timeoutMs ?? this.timeoutMs);
		if (this.#dialogs) deadline.pause();
		this.#deadlines.add(deadline);
		const signal = AbortSignal.any([
			this.#lifetime.signal,
			deadline.signal,
			...(options.signal ? [options.signal] : []),
		]);
		// The client would count the time that the user takes to answer a request of the server.
		const request = { ...options, signal, timeoutMs: Number.POSITIVE_INFINITY };
		try {
			return await this.runWithClient(operation, request, signal, toolCall);
		} finally {
			deadline.pause();
			this.#deadlines.delete(deadline);
		}
	}

	private async runWithClient<T>(
		operation: (client: McpClient, options: McpRequestOptions) => Promise<T>,
		request: McpRequestOptions,
		signal: AbortSignal,
		toolCall: boolean,
	): Promise<T> {
		const client = await untilAborted(this.open(), signal);
		try {
			return await operation(client, request);
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof McpSessionExpiredError) {
				await untilAborted(this.retire(client), signal);
				const next = await untilAborted(this.open(), signal);
				return await operation(next, request);
			}
			if (
				this.oauthUrl &&
				(error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError)
			) {
				this.state = "needs-auth";
				this.error = this.redact(errorMessage(error));
				this.changed();
			}
			if (!toolCall && transient(error)) return await operation(client, request);
			throw error;
		}
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options: McpRequestOptions,
	): Promise<{ result: CallToolResult; repeated: boolean }> {
		let dispatched = false;
		let repeated = false;
		try {
			const result = await this.withClient(
				(client, request) => {
					if (!this.tools.has(name)) throw new Error(`MCP tool "${this.entry.name}/${name}" is no longer available`);
					repeated = dispatched;
					dispatched = true;
					return client.callTool(name, args, request);
				},
				options,
				true,
			);
			return { result, repeated };
		} catch (error) {
			const message = this.redact(errorMessage(error));
			throw new Error(repeated ? `${message}\nThe MCP tool may have run twice.` : message, { cause: error });
		}
	}

	async close() {
		this.#lifetime.abort(new Error("MCP generation closed"));
		const opening = this.#opening;
		await this.retire();
		await opening?.catch((error) => this.log("shutdown", errorMessage(error)));
		await this.#cleanup;
	}
}
