import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	authorizeMcp,
	listenForLoopbackSignIn,
	type McpAuthorizationResponse,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	type McpOAuthSettings,
	type McpOAuthState,
	type McpSignInRedirect,
	type OAuthChallenge,
	OAuthError,
	parseWwwAuthenticate,
	stepUpScope,
	waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { APP_NAME, formatJson, isRecord, parseJsonObject, readPrivateFile, withFileLock } from "../config/index.ts";
import type { McpHttpServerConfig } from "../extensions/index.ts";
import { writeFileAtomic } from "../fs/index.ts";
import { secureFetch } from "./network.ts";
import { secureUrl } from "./validation.ts";

export class McpOAuthCredentialStore {
	private readonly path: string;
	private readonly agentDir: string;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.path = join(agentDir, "mcp-auth.json");
	}

	private async read() {
		const text = await readPrivateFile(this.path);
		try {
			return text === undefined ? {} : parseJsonObject(text);
		} catch (error) {
			throw new Error(`Invalid MCP credential JSON in ${this.path}`, {
				cause: error instanceof SyntaxError ? undefined : error,
			});
		}
	}

	forServer(name: string, url: string) {
		const legacy = new URL(url).href;
		const key = `${mcpNamespace(name)}|${legacy}`;
		const get = (document: Record<string, unknown>): McpOAuthState | undefined => {
			const value = document[key] ?? document[legacy];
			if (value === undefined) return;
			if (!isRecord(value) || value.serverUrl !== legacy)
				throw new Error(`Invalid OAuth state for MCP server "${name}"`);
			return { ...value, serverUrl: legacy };
		};
		const edit = async (update: (current?: McpOAuthState) => McpOAuthState | null | undefined) => {
			await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
			return withFileLock(this.path, async (beforeRename) => {
				const document = await this.read();
				const current = get(document);
				const next = update(current);
				if (next === undefined) return false;
				delete document[legacy];
				const fields: Record<string, unknown> = { ...next };
				if (next)
					document[key] = {
						...current,
						...next,
						...Object.fromEntries(
							["clientInformation", "tokens", "tokensExpireAt", "codeVerifier", "oauthState", "discovery"].map(
								(field) => [field, Object.hasOwn(next, field) ? fields[field] : undefined],
							),
						),
					};
				else delete document[key];
				await writeFileAtomic(this.path, formatJson(document), { mode: 0o600, beforeRename });
				return true;
			});
		};
		return {
			load: async () => {
				const document = await this.read();
				const state = get(document);
				if (state && !Object.hasOwn(document, key)) {
					// Atomically assign an older URL-only grant to the first server to read it.
					await edit((current) => (current && isDeepStrictEqual(current, state) ? current : undefined));
					return get(await this.read());
				}
				return state;
			},
			commit: (previous: McpOAuthState | undefined, next: McpOAuthState) =>
				edit((current) => (isDeepStrictEqual(current, previous) ? next : undefined)),
			remove: () => edit((current) => (current ? null : undefined)),
			/** One refresh at a time over all processes: many servers accept a refresh token only once. */
			exclusive: async <T>(work: (assertHeld: () => Promise<void>) => Promise<T>, signal: AbortSignal): Promise<T> => {
				await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
				const id = createHash("sha256").update(key).digest("hex");
				return withFileLock(join(this.agentDir, `mcp-auth-${id}`), work, signal);
			},
		};
	}
}

export function usesOAuth(config: McpHttpServerConfig): boolean {
	return (
		secureUrl(new URL(config.url)) &&
		!config.auth &&
		!Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization")
	);
}

export async function resolveOAuthSettings(
	config: McpHttpServerConfig,
	resolveValue: (value: string, signal: AbortSignal) => Promise<string | undefined>,
	signal: AbortSignal,
): Promise<McpOAuthSettings> {
	const { authServerMetadataUrl, clientId, clientSecret, ...settings } = config.oauth ?? {};
	const resolve = async (value: string | undefined, field: string) => {
		if (value === undefined) return;
		const resolved = await resolveValue(value, signal);
		if (resolved === undefined) throw new Error(`Could not resolve OAuth ${field}`);
		return resolved;
	};
	return {
		...settings,
		clientId: await resolve(clientId, "clientId"),
		clientSecret: await resolve(clientSecret, "clientSecret"),
		authServerMetadataUrl: authServerMetadataUrl ? new URL(authServerMetadataUrl) : undefined,
	};
}

export interface McpSignInPrompt {
	showAuthorizationUrl(url: URL): void;
	promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>;
}

interface OAuthConnectionOptions {
	url: string;
	store: ReturnType<McpOAuthCredentialStore["forServer"]>;
	settings: (signal: AbortSignal) => Promise<McpOAuthSettings>;
	fetch: McpFetch;
	signal: AbortSignal;
}

function cimdCallback(url: string): boolean {
	const parsed = new URL(url);
	return (
		parsed.protocol === "http:" &&
		["localhost", "127.0.0.1"].includes(parsed.hostname) &&
		parsed.pathname === "/callback"
	);
}

const clientMetadataDocuments = { baseUrl: "https://pi.dev/oauth", listsRedirectUrl: cimdCallback };

function redirectUris(state: McpOAuthState): string[] {
	const client = state.clientInformation;
	return isRecord(client) && Array.isArray(client.redirect_uris)
		? client.redirect_uris.filter((value): value is string => typeof value === "string" && URL.canParse(value))
		: [];
}

function stagedProvider(options: {
	url: string;
	initial?: McpOAuthState;
	redirectUrl: string;
	settings: McpOAuthSettings;
	onRedirect: (url: URL) => void;
}) {
	const { url, redirectUrl, settings, onRedirect } = options;
	let state = options.initial;
	const provider = new McpOAuthProvider({
		serverUrl: url,
		redirectUrl,
		clientId: settings.clientId,
		clientSecret: settings.clientSecret,
		clientMetadata: {
			client_name: settings.clientName ?? APP_NAME,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: settings.clientSecret ? "client_secret_post" : "none",
			scope: settings.scope,
		},
		clientMetadataDocument:
			settings.clientRegistration === "cimd"
				? (metadata) => {
						if (!cimdCallback(redirectUrl)) throw new Error("CIMD requires the loopback /callback redirect URL");
						if (
							!metadata?.client_id_metadata_document_supported ||
							!metadata.token_endpoint_auth_methods_supported?.includes("none")
						) {
							throw new Error(
								"The authorization server does not support Client ID Metadata Documents for public clients",
							);
						}
						if (metadata.authorization_response_iss_parameter_supported) {
							return { url: `${clientMetadataDocuments.baseUrl}/client.json`, redirectUrl };
						}
						const resource = new URL(url);
						resource.hash = "";
						const id = createHash("sha256").update(resource.href).digest().subarray(0, 9).toString("base64url");
						const redirect = new URL(redirectUrl);
						redirect.pathname += `/${id}`;
						return { url: `${clientMetadataDocuments.baseUrl}/${id}/client.json`, redirectUrl: redirect.href };
					}
				: undefined,
		store: {
			load: () => state,
			save: (next) => {
				state = next;
			},
		},
		onRedirect,
	});
	return { provider, state: () => state };
}

function flowOptions(
	options: Pick<OAuthConnectionOptions, "url" | "fetch" | "signal">,
	settings: McpOAuthSettings,
	challenge?: OAuthChallenge,
) {
	return {
		serverUrl: options.url,
		authorizationServerMetadataUrl: settings.authServerMetadataUrl,
		resourceMetadataUrl: challenge?.resourceMetadataUrl,
		fetch: secureFetch(options.fetch, options.signal, true),
		signal: options.signal,
	};
}

export function createMcpAuthProvider(
	options: OAuthConnectionOptions,
	onChallenge: (challenge: OAuthChallenge) => void,
): AuthProvider & { settled(): Promise<void> } {
	let pending: Promise<string | undefined> | undefined;
	let rejectedGrant: string | undefined;
	let retryAfter = 0;
	const refresh = (rejected?: string, challenge?: OAuthChallenge) => {
		pending ??= options.store
			.exclusive(async (assertHeld) => {
				const previous = await options.store.load();
				const token = previous?.tokens?.access_token;
				if (rejected !== undefined && token && token !== rejected) return token;
				const grant = previous?.tokens?.refresh_token;
				if (!previous || !grant || (grant === rejectedGrant && Date.now() < retryAfter)) {
					throw new McpOAuthAuthorizationRequiredError();
				}
				const requireSignIn = async () => {
					// A login in another process replaces the grant without this lock.
					const current = (await options.store.load())?.tokens?.access_token;
					if (current && current !== token) return current;
					rejectedGrant = grant;
					retryAfter = Date.now() + 30_000;
					throw new McpOAuthAuthorizationRequiredError();
				};
				const signal = AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]);
				const settings = await options.settings(signal);
				const { provider, state } = stagedProvider({
					url: options.url,
					initial:
						challenge?.resourceMetadataUrl &&
						challenge.resourceMetadataUrl.href !== previous.discovery?.resourceMetadataUrl
							? { ...previous, discovery: undefined }
							: previous,
					settings,
					redirectUrl: settings.callbackUrl ?? redirectUris(previous)[0] ?? "http://127.0.0.1/callback",
					onRedirect: () => {
						throw new McpOAuthAuthorizationRequiredError();
					},
				});
				let result: Awaited<ReturnType<typeof authorizeMcp>>;
				try {
					result = await authorizeMcp(provider, {
						...flowOptions({ ...options, signal }, settings, challenge),
						refreshOnly: true,
					});
				} catch (error) {
					if (
						error instanceof OAuthError &&
						["access_denied", "invalid_grant", "invalid_client"].includes(error.code)
					) {
						return requireSignIn();
					}
					throw error;
				}
				const next = state();
				if (result !== "AUTHORIZED" || !next?.tokens) return requireSignIn();
				await assertHeld();
				const committed = await options.store.commit(previous, next);
				if (committed) return next.tokens.access_token;
				const current = await options.store.load();
				if (!current?.tokens) throw new McpOAuthAuthorizationRequiredError();
				return current.tokens.access_token;
			}, options.signal)
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};
	return {
		async token() {
			if (pending) return pending;
			const state = await options.store.load();
			if (state?.tokensExpireAt !== undefined && state.tokensExpireAt <= Date.now() + 30_000) {
				return refresh(state.tokens?.access_token);
			}
			return state?.tokens?.access_token;
		},
		async onUnauthorized({ response, token }) {
			const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
			onChallenge(challenge);
			if (challenge.error === "insufficient_scope") throw new McpOAuthAuthorizationRequiredError();
			await refresh(token, challenge);
		},
		async settled() {
			await pending;
		},
	};
}

export async function signInMcpServer(
	options: OAuthConnectionOptions & { prompt: McpSignInPrompt; challenge?: OAuthChallenge },
): Promise<void> {
	if (!secureUrl(new URL(options.url))) throw new Error("MCP OAuth requires HTTPS or a loopback HTTP URL");
	const { store, url, signal, prompt } = options;
	const settings = await options.settings(signal);
	const previous = await store.load();
	const { callback, redirectUrl } = await listenForLoopbackSignIn({
		serverUrl: url,
		store: {
			load: () => previous,
			save: async (state) => {
				if (!(await store.commit(previous, state))) throw new Error("MCP OAuth state changed during login");
			},
		},
		settings,
		...(settings.clientRegistration === "cimd" ? { clientMetadataDocuments } : {}),
	});
	try {
		await completeBrowserSignIn({
			...options,
			settings,
			previous,
			redirectUrl,
			async receive(authorization) {
				prompt.showAuthorizationUrl(new URL(authorization.authorizationUrl));
				return waitForLoopbackSignIn({
					callback,
					authorization,
					promptForRedirectUrl: prompt.promptForRedirectUrl,
					signal,
				});
			},
		});
	} finally {
		await callback.close();
	}
}

/** Shared authorization exchange. The application supplies the user-facing callback step. */
export async function completeBrowserSignIn(
	options: Omit<OAuthConnectionOptions, "settings"> & {
		settings: McpOAuthSettings;
		previous?: McpOAuthState;
		redirectUrl: string;
		challenge?: OAuthChallenge;
		receive: (authorization: McpSignInRedirect) => Promise<McpAuthorizationResponse>;
	},
): Promise<void> {
	const { url, store, settings, previous, redirectUrl, signal, challenge } = options;
	if (!secureUrl(new URL(url))) throw new Error("MCP OAuth requires HTTPS or a loopback HTTP URL");
	signal.throwIfAborted();
	let browserUrl: URL | undefined;
	const initial = previous && { ...previous };
	if (initial) {
		delete initial.oauthState;
		delete initial.codeVerifier;
		delete initial.discovery;
		if (
			!settings.clientId &&
			(settings.clientRegistration === "cimd" || !redirectUris(initial).includes(redirectUrl))
		) {
			delete initial.clientInformation;
			delete initial.tokens;
			delete initial.tokensExpireAt;
		}
	}
	const { provider, state } = stagedProvider({
		url,
		initial,
		settings,
		redirectUrl,
		onRedirect: (next) => {
			browserUrl = next;
		},
	});
	const flow = flowOptions(options, settings, challenge);
	const scope =
		[
			...new Set(
				[
					settings.scope,
					challenge?.error === "insufficient_scope"
						? stepUpScope(previous?.tokens?.scope, challenge.scope)
						: challenge?.scope,
				].flatMap((item) => item?.split(/\s+/).filter(Boolean) ?? []),
			),
		].join(" ") || undefined;
	await authorizeMcp(provider, { ...flow, scope, skipRefresh: true });
	if (!browserUrl || !secureUrl(browserUrl))
		throw new Error("MCP authorization requires an HTTPS or loopback browser URL");
	const authorization: McpSignInRedirect = {
		kind: "redirect",
		authorizationUrl: browserUrl.href,
		redirectUrl: browserUrl.searchParams.get("redirect_uri") ?? redirectUrl,
		state: await provider.state(),
		scope: browserUrl.searchParams.get("scope") ?? scope,
	};
	const response = await options.receive(authorization);
	if (response.state !== authorization.state) throw new Error("The OAuth callback belongs to a different sign-in");
	signal.throwIfAborted();
	await authorizeMcp(provider, {
		...flow,
		scope: authorization.scope,
		authorizationRedirectUrl: authorization.redirectUrl,
		authorizationCode: response.code,
		iss: response.iss,
	});
	const next = state();
	if (!next?.tokens) throw new Error("MCP OAuth did not return tokens");
	if (!(await store.commit(previous, next))) throw new Error("MCP OAuth state changed during login");
}
