import { isDeepStrictEqual } from "node:util";
import {
	createMcpToolName,
	isMcpInputSchemaDeclarable,
	type Tool as McpTool,
	mcpNamespace,
	mcpServerSummary,
} from "@earendil-works/pi-mcp";
import { getAgentDir } from "../config/index.ts";
import type {
	ExtensionContext,
	ExtensionFactory,
	HostedToolRegistration,
	McpExposure,
	RegisteredMcpServer,
	ToolDefinition,
	ToolRendererResolver,
} from "../extensions/index.ts";
import { openBrowser } from "../process/index.ts";
import { loadMcpConfig, type McpServerConfigPatch, type McpServerEntry, updateMcpServerConfig } from "./config.ts";
import { askUser } from "./elicitation.ts";
import { getMcpToolExposure, possibleExposures } from "./exposure.ts";
import { untilAborted } from "./network.ts";
import type { McpSignInPrompt } from "./oauth.ts";
import { createMcpOutputStore } from "./output.ts";
import type { McpResourceServer } from "./resources.ts";
import { loadMcpRuntime } from "./runtime.lazy.ts";
import type { McpCredentialEnvironment, McpElicitation, McpServerConnection, McpTransportFactory } from "./runtime.ts";
import type { McpToolDetails } from "./tools.ts";
import { type McpManager, type McpMenuView, showMcpManager } from "./ui.ts";

export { loadMcpCommand } from "./cli.lazy.ts";
export type { McpSignInPrompt } from "./oauth.ts";
export { loadMcpRuntime } from "./runtime.lazy.ts";
export type { McpTransportFactory } from "./runtime.ts";
export type { McpMenu, McpMenuView } from "./ui.ts";
export { validateMcpServerConfig } from "./validation.ts";

export interface McpExtensionOptions {
	agentDir?: string;
	homedir?: string;
	disabled?: boolean;
	createTransport?: McpTransportFactory;
	startTimeoutMs?: number;
	/** Supplies the session model credential names. Without it, stdio inherits only explicitly configured env. */
	credentialEnvironment?: McpCredentialEnvironment;
	directWaitMs?: number;
	allowTool?: (name: string) => boolean;
	activateTool?: (name: string) => boolean;
	report?: (message: string) => void;
	suppressPromptSection?: boolean;
	toolRenderer?: (...args: [...Parameters<ToolRendererResolver>, label?: string]) => ReturnType<ToolRendererResolver>;
	managerView?: McpMenuView;
	openBrowser?: (url: string) => Promise<boolean>;
	login?: (
		context: ExtensionContext,
		name: string,
		run: (prompt: McpSignInPrompt, signal: AbortSignal) => Promise<void>,
	) => Promise<void>;
}

export const MCP_SERVERS_SECTION = "mcp_servers";
const CODEMODE = "codemode";
const TOOL_SEARCH = "tool_search";
const MAX_SECTION = 4096;

export function renderServersSection(
	entries: readonly McpServerEntry[],
	discover: ReadonlySet<McpExposure>,
	/** Servers whose direct tools {@link isDemoted} moved to code mode. */
	demoted: ReadonlySet<string> = new Set(),
): string | undefined {
	const lines: string[] = [];
	let length = 0;
	let omitted = 0;
	for (const { name, config } of entries) {
		if (config.enabled === false) continue;
		const exposures = possibleExposures(config);
		const access = [
			exposures.has("direct") && "direct tools when available",
			(exposures.has("codemode") || exposures.has("deferred") || demoted.has(name)) &&
				discover.has("codemode") &&
				"codemode api()",
			exposures.has("deferred") && discover.has("deferred") && TOOL_SEARCH,
		].filter(Boolean);
		if (!access.length) continue;
		const description = mcpServerSummary(config.description, undefined).slice(0, 250).replace(/[<>]/g, "");
		const line = `- ${mcpNamespace(name)} (${access.join(", ")})${description ? `: ${description}` : ""}`;
		if (length + line.length + 1 > MAX_SECTION - 80) omitted++;
		else {
			lines.push(line);
			length += line.length + 1;
		}
	}
	if (omitted) lines.push(`- ${omitted} more configured MCP servers.`);
	return lines.length ? lines.join("\n") : undefined;
}

/**
 * Whether a tool configured `direct` has parameter names providers reject. Declared, it would make every request
 * fail, so it gets exposure `codemode`: callable from scripts, never declared, not even by tool_search.
 */
function isDemoted(entry: McpServerEntry, tool: McpTool): boolean {
	return getMcpToolExposure(entry.config, tool.name) === "direct" && !isMcpInputSchemaDeclarable(tool.inputSchema);
}

/** The tools of a connected server that {@link isDemoted} moves to codemode. */
function demotedTools(connection: McpServerConnection): McpTool[] {
	return [...connection.tools.values()].filter((tool) => isDemoted(connection.entry, tool));
}

const byName = <T extends { name: string }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function hasHostRegistration(pi: Parameters<ExtensionFactory>[0]): pi is HostedToolRegistration {
	return (
		"replaceRegisteredTools" in pi &&
		typeof pi.replaceRegisteredTools === "function" &&
		"prepareModelRequests" in pi &&
		typeof pi.prepareModelRequests === "function" &&
		"elicitationPolicy" in pi &&
		typeof pi.elicitationPolicy === "function"
	);
}

interface Generation {
	manager: McpManager;
	snapshot(): Promise<void>;
	section(): string | undefined;
	label(name: string): string | undefined;
	close(): Promise<void>;
	registered(servers: RegisteredMcpServer[]): Promise<void>;
	discoveryReady(signal?: AbortSignal): Promise<void>;
}

export function createMcpExtension(options: McpExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		if (options.disabled) return;
		if (!hasHostRegistration(pi)) throw new Error("MCP requires the notagent-lite extension host");
		const { replaceRegisteredTools, prepareModelRequests, elicitationPolicy } = pi;
		let current: Generation | undefined;
		const allowTool = options.allowTool ?? (() => true);
		if (options.disabled === undefined)
			pi.registerFlag("no-mcp", {
				description: "Disable the built-in MCP extension for this run",
				type: "boolean",
				default: false,
			});
		pi.registerCommand("mcp", {
			description: "Manage MCP servers",
			getArgumentCompletions: (prefix) => {
				const words = prefix.trimStart().split(/\s+/);
				const entries =
					words.length < 2
						? ["status", "logs", "reconnect", "login", "logout"]
						: (current?.manager.connections().map(({ entry }) => `${words[0]} ${entry.name}`) ?? []);
				return entries
					.filter((value) => value.startsWith(prefix.trimStart()))
					.map((value) => ({ value, label: value }));
			},
			handler: async (args, context) => {
				if (pi.getFlag("no-mcp")) {
					context.ui.notify("MCP is disabled for this run", "info");
					return;
				}
				await context.waitForIdle();
				if (current) await showMcpManager(current.manager, context, args, options.login, options.managerView);
			},
		});
		if (options.toolRenderer)
			pi.registerToolRenderer((name, next) =>
				pi.getFlag("no-mcp") ? next() : options.toolRenderer?.(name, next, current?.label(name)),
			);
		pi.on("session_start", async (...[, context]) => {
			if (pi.getFlag("no-mcp")) return;
			await current?.close();
			current = await start(context);
			await current.registered(pi.getMcpServers());
			prepareModelRequests(current.snapshot);
		});
		pi.on("mcp_servers_change", async ({ servers }) => {
			await current?.registered(servers);
		});
		pi.on("session_shutdown", async () => {
			await current?.close();
		});
		pi.on("tool_call", async (event, context) => {
			if (event.toolName === TOOL_SEARCH) {
				await current?.discoveryReady(context.signal);
			}
		});
		// The section lists the configured servers, so it does not change while they connect. Their tools
		// name it as `listedIn`, so the `codemode` section does not list them again.
		pi.on("before_agent_start", async (event) => {
			if (!current) return;
			const section = current.section();
			if (section) event.systemPromptOptions.sections[MCP_SERVERS_SECTION] = section;
		});

		async function start(context: ExtensionContext): Promise<Generation> {
			const agentDir = options.agentDir ?? getAgentDir();
			const cwd = context.cwd;
			const projectTrusted = context.isProjectTrusted();
			const [
				{ McpServerConnection, McpOAuthCredentialStore, createMcpLog, errorMessage },
				{ createMcpToolDefinition },
				{ createMcpResourceToolDefinitions },
			] = await Promise.all([loadMcpRuntime(), import("./tools.ts"), import("./resources.ts")]);
			const elicitation: McpElicitation = {
				available: () => context.hasUI || elicitationPolicy()?.canAnswer() === true,
				answer: async (request, signal) => {
					const open = options.openBrowser ?? openBrowser;
					const ask = context.hasUI ? () => askUser(request, context.ui, open, signal) : undefined;
					const policy = elicitationPolicy();
					if (policy) return policy.resolve(request, ask, signal);
					return (await ask?.()) ?? { action: "cancel" };
				},
				completed: (server) => elicitationPolicy()?.completed(server),
			};
			const credentials = new McpOAuthCredentialStore(agentDir);
			const log = createMcpLog(agentDir);
			const closing = new AbortController();
			const output = createMcpOutputStore();
			let config = await loadMcpConfig({ agentDir, cwd, projectTrusted, homedir: options.homedir });
			let registrations: RegisteredMcpServer[] = [];
			const sessionEdits = new Map<string, McpServerConfigPatch>();
			const connections = new Map<string, McpServerConnection>();
			const reservedNames = new Set(pi.getAllTools().map(({ name }) => name));
			const direct = new Set<string>();
			let declarations: ToolDefinition<import("typebox").TSchema, McpToolDetails>[] = [];
			const labels = new Map<string, string>();
			const indirect = new Map<
				string,
				{
					definition: ToolDefinition<import("typebox").TSchema, McpToolDetails>;
					tool: import("@earendil-works/pi-mcp").Tool;
				}
			>();
			const settled = new Map<McpServerConnection, Promise<unknown>>();
			const pending = new Set<Promise<unknown>>();
			let snapshot: Promise<void> | undefined;
			let section: string | undefined;
			let managedDiscovery = new Set<string>();
			let overridden: string[] = [];
			let syncing = Promise.resolve();
			const listeners = new Set<() => void>();
			const changedView = () => {
				for (const listener of listeners) listener();
			};
			const queue: { connection: McpServerConnection; done: () => void }[] = [];
			let opening = 0;
			const drain = () => {
				while (opening < 8 && queue.length && !closing.signal.aborted) {
					const next = queue.shift();
					if (!next) break;
					if (connections.get(next.connection.entry.name) !== next.connection) {
						next.done();
						continue;
					}
					opening++;
					void next.connection
						.open()
						.then(next.done, next.done)
						.finally(() => {
							opening--;
							drain();
						});
				}
			};

			// Include queued servers. A script may call a server before it gets an opening slot.
			const arrivals = new Map<McpServerConnection, PromiseWithResolvers<void>>();
			const startArrival = (connection: McpServerConnection) => {
				if (arrivals.has(connection)) return;
				const { name, config } = connection.entry;
				const exposure = possibleExposures(config);
				if (!exposure.has("codemode") && !exposure.has("deferred")) return;
				const arrival = Promise.withResolvers<void>();
				arrivals.set(connection, arrival);
				pi.registerPendingNamespace(
					{
						name: mcpNamespace(name),
						aliases: [name],
						listedIn: MCP_SERVERS_SECTION,
						description: config.description?.slice(0, 250),
					},
					arrival.promise,
				);
			};
			const finishArrival = (connection: McpServerConnection, reason?: string) => {
				const arrival = arrivals.get(connection);
				if (!arrival) return;
				arrivals.delete(connection);
				if (reason) arrival.reject(new Error(reason));
				else arrival.resolve();
			};
			const launch = (connection: McpServerConnection) => {
				startArrival(connection);
				const completion = Promise.withResolvers<void>();
				settled.set(connection, completion.promise);
				queue.push({ connection, done: completion.resolve });
			};

			const resourceServers = async (name?: string, signal?: AbortSignal) => {
				const eligible = [...connections.values()].filter(
					({ entry }) =>
						(name === undefined || name === entry.name) &&
						entry.config.enabled !== false &&
						(entry.config.exposure ?? "codemode") !== "hidden",
				);
				const lifetime = signal ? AbortSignal.any([signal, closing.signal]) : closing.signal;
				const readiness = eligible.map(async (connection) => {
					const initial = settled.get(connection);
					await initial;
					lifetime.throwIfAborted();
					if (connections.get(connection.entry.name) !== connection) throw new Error("MCP connection changed");
					if (connection.state === "disconnected") {
						if (settled.get(connection) === initial) {
							launch(connection);
							drain();
						}
						await settled.get(connection);
					} else if (connection.state === "connecting") {
						await connection.open();
					}
					if (connection.state !== "connected") throw new Error(connection.error ?? connection.state);
					if (!connection.resources) return;
					const server: McpResourceServer = {
						name: connection.entry.name,
						timeoutMs: connection.timeoutMs,
						resourcesPage: (...[cursor, options]: Parameters<McpResourceClient["listResourcesPage"]>) =>
							connection.withClient((client, request) => client.listResourcesPage(cursor, request), options ?? {}),
						resourceTemplatesPage: (...[cursor, options]: Parameters<McpResourceClient["listResourceTemplatesPage"]>) =>
							connection.withClient(
								(client, request) => client.listResourceTemplatesPage(cursor, request),
								options ?? {},
							),
						readResource: (...[uri, options]: Parameters<McpResourceClient["readResource"]>) =>
							connection.withClient((client, request) => client.readResource(uri, request), options ?? {}),
					};
					return server;
				});
				const results = await untilAborted(Promise.allSettled(readiness), lifetime);
				return {
					servers: results.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : [])),
					errors: results.flatMap((result, index) => {
						const connection = eligible[index];
						if (result.status === "fulfilled" || !connection) return [];
						return [{ server: connection.entry.name, error: errorMessage(result.reason) }];
					}),
				};
			};

			const names = (connection: McpServerConnection) => {
				const totals = new Map<string, number>();
				const namespace = mcpNamespace(connection.entry.name);
				const overlapping = [...connections.values()]
					.map(({ entry }) => mcpNamespace(entry.name))
					.filter(
						(other) =>
							other !== namespace && (other.startsWith(`${namespace}__`) || namespace.startsWith(`${other}__`)),
					);
				for (const raw of connection.tools.keys()) {
					const name = createMcpToolName(connection.entry.name, raw);
					totals.set(name, (totals.get(name) ?? 0) + 1);
				}
				return [...connection.tools.values()]
					.map((tool) => ({
						name: createMcpToolName(
							connection.entry.name,
							tool.name,
							(name) =>
								reservedNames.has(name) ||
								(totals.get(name) ?? 0) > 1 ||
								overlapping.some((other) => name.startsWith(`${other}__`)),
						),
						tool,
						exposure: isDemoted(connection.entry, tool)
							? ("codemode" as const)
							: getMcpToolExposure(connection.entry.config, tool.name),
						connection,
						saveOutput: output.save,
						listedIn: options.suppressPromptSection ? undefined : MCP_SERVERS_SECTION,
					}))
					.sort(byName);
			};

			const publish = () => {
				const definitions = [...declarations, ...[...indirect.values()].map(({ definition }) => definition)];
				labels.clear();
				for (const { name, label } of definitions) labels.set(name, label);
				replaceRegisteredTools(definitions);
			};

			const withdrawIndirect = (connection: McpServerConnection, keep: ReadonlySet<string>) => {
				const namespace = mcpNamespace(connection.entry.name);
				let removed = false;
				for (const [name, { definition }] of indirect) {
					if (definition.namespace?.name !== namespace || keep.has(name)) continue;
					indirect.delete(name);
					removed = true;
				}
				return removed;
			};

			const updateIndirect = (connection: McpServerConnection) => {
				const keep = new Set<string>();
				let updated = false;
				for (const candidate of names(connection)) {
					if (
						direct.has(candidate.name) ||
						candidate.exposure === "direct" ||
						candidate.exposure === "hidden" ||
						!allowTool(candidate.name)
					)
						continue;
					keep.add(candidate.name);
					const previous = indirect.get(candidate.name);
					if (previous && isDeepStrictEqual(previous.tool, candidate.tool)) continue;
					const definition = createMcpToolDefinition(candidate);
					indirect.set(candidate.name, { definition, tool: candidate.tool });
					updated = true;
				}
				return withdrawIndirect(connection, keep) || updated;
			};

			const changed = (connection: McpServerConnection) => {
				if (closing.signal.aborted || connections.get(connection.entry.name) !== connection) return;
				changedView();
				const updated =
					connection.state === "connected" ? updateIndirect(connection) : withdrawIndirect(connection, new Set());
				if (updated) publish();
				if (connection.state === "connecting") startArrival(connection);
				else if (connection.state === "connected") finishArrival(connection);
				else finishArrival(connection, connection.error || connection.state);
				if (
					connection.state === "failed" ||
					connection.state === "needs-auth" ||
					(connection.state === "connected" &&
						(connection.omitted || connection.shortened || demotedTools(connection).length))
				) {
					const demoted = connection.state === "connected" ? demotedTools(connection) : [];
					const message =
						connection.state === "connected"
							? [
									connection.omitted && "Only the first 128 tools were kept. Additional tools were omitted.",
									connection.shortened > 0 && `${connection.shortened} descriptions were limited to 1024 characters.`,
									demoted.length > 0 &&
										`${demoted.map((tool) => tool.name).join(", ")} only reachable from codemode (parameter names providers reject).`,
								]
									.filter(Boolean)
									.join(" ")
							: [connection.error, connection.stderr].filter(Boolean).join("\n");
					const notice = `MCP ${connection.entry.name} (${connection.state}): ${message}`;
					if (context.mode === "tui") context.ui.notify(notice, "warning");
					else options.report?.(notice);
				}
			};

			const syncEntries = async () => {
				const entries = new Map(config.servers.map((entry) => [mcpNamespace(entry.name), entry]));
				overridden = [];
				for (const { name, config, extensionPath } of registrations) {
					const namespace = mcpNamespace(name);
					if (entries.has(namespace))
						overridden.push(`${name} from ${extensionPath} is overridden by file configuration`);
					else
						entries.set(namespace, {
							name,
							config: { ...config, ...sessionEdits.get(name) },
							source: extensionPath,
							scope: "extension",
						});
				}
				const removed = [];
				let withdrawn = false;
				for (const [name, connection] of connections) {
					const next = entries.get(mcpNamespace(name));
					if (next && JSON.stringify(next) === JSON.stringify(connection.entry)) continue;
					finishArrival(connection, "MCP configuration changed");
					connections.delete(name);
					settled.delete(connection);
					withdrawn = withdrawIndirect(connection, new Set()) || withdrawn;
					removed.push(connection.close());
				}
				if (withdrawn) publish();
				await Promise.all(removed);
				if (closing.signal.aborted) return;
				const ordered = [...entries.values()].sort(
					(a, b) =>
						Number(possibleExposures(b.config).has("direct")) - Number(possibleExposures(a.config).has("direct")) ||
						byName(a, b),
				);
				for (const entry of ordered) {
					if (connections.has(entry.name)) continue;
					const connection = new McpServerConnection({
						entry,
						cwd,
						credentials,
						log,
						change: changed,
						createTransport: options.createTransport,
						startTimeoutMs:
							options.startTimeoutMs ??
							(possibleExposures(entry.config).has("direct")
								? Math.min(10_000, (entry.config.timeout ?? 60) * 1000)
								: undefined),
						credentialEnvironment: options.credentialEnvironment,
						providerToken: (provider) => context.modelRegistry.getApiKeyForProvider(provider),
						elicitation,
					});
					connections.set(entry.name, connection);
					if (entry.config.enabled !== false) launch(connection);
				}
				drain();
				changedView();
			};

			const sync = () => {
				const next = syncing.then(syncEntries);
				syncing = next.catch((error) => context.ui.notify(`MCP configuration: ${String(error)}`, "error"));
				return next;
			};

			const discovery = () => {
				const entries = [...connections.values()].map(({ entry }) => entry).sort(byName);
				const exposures = new Set(
					entries
						.filter(({ config }) => config.enabled !== false)
						.flatMap(({ config }) => [...possibleExposures(config)]),
				);
				// A connected server's demoted tools need codemode.
				const demoted = new Set(
					[...connections.values()]
						.filter(
							(connection) =>
								connection.entry.config.enabled !== false &&
								connection.state === "connected" &&
								demotedTools(connection).length > 0,
						)
						.map(({ entry }) => entry.name),
				);
				if (demoted.size) exposures.add("codemode");
				const found = new Set(
					pi
						.getAllTools()
						.filter((tool) => tool.reachesTools && tool.exposure !== "hidden" && allowTool(tool.name))
						.map(({ name }) => name),
				);
				const desired = new Set<string>();
				const visible = new Set<McpExposure>();
				if (exposures.has("codemode") && found.has(CODEMODE) && config.autoEnableCodemode !== false)
					desired.add(CODEMODE);
				if (exposures.has("deferred") && found.has(TOOL_SEARCH)) desired.add(TOOL_SEARCH);
				const active = pi.getActiveTools().filter((name) => !managedDiscovery.has(name) || desired.has(name));
				managedDiscovery = new Set([...desired].filter((name) => managedDiscovery.has(name) || !active.includes(name)));
				for (const name of desired) if (!active.includes(name)) active.push(name);
				if (active.includes(CODEMODE)) visible.add("codemode");
				if (active.includes(TOOL_SEARCH)) visible.add("deferred");
				section = options.suppressPromptSection ? undefined : renderServersSection(entries, visible, demoted);
				return active;
			};

			const rebuild = async () => {
				const candidates = [...connections.values()].filter(
					({ entry }) => entry.config.enabled !== false && possibleExposures(entry.config).has("direct"),
				);
				const readiness = Promise.allSettled(candidates.map((connection) => settled.get(connection)));
				const deadline = AbortSignal.timeout(Math.min(10_000, options.directWaitMs ?? 10_000));
				try {
					await untilAborted(readiness, AbortSignal.any([deadline, closing.signal]));
				} catch (error) {
					if (closing.signal.aborted) throw error;
				}
				if (closing.signal.aborted) return;
				const active = discovery().filter((name) => !direct.has(name));
				if (direct.size) pi.setActiveTools(active);
				direct.clear();
				const definitions = candidates
					.filter((connection) => connection.state === "connected")
					.flatMap(names)
					.filter(({ name, exposure }) => exposure === "direct" && allowTool(name))
					.map(createMcpToolDefinition);
				const resourceConnections = [...connections.values()].filter(
					(connection) =>
						connection.entry.config.enabled !== false && (connection.entry.config.exposure ?? "codemode") !== "hidden",
				);
				const resourceExposures = new Set(resourceConnections.map(({ entry }) => entry.config.exposure ?? "codemode"));
				const resourceExposure = resourceConnections.some(
					(connection) => connection.resources && connection.entry.config.exposure === "direct",
				)
					? "direct"
					: resourceExposures.has("codemode")
						? "codemode"
						: resourceExposures.has("deferred")
							? "deferred"
							: "hidden";
				const helpers = createMcpResourceToolDefinitions({
					exposure: resourceExposure,
					servers: resourceServers,
					saveOutput: output.save,
				});
				declarations = [
					...definitions,
					...helpers.filter(({ name }) => allowTool(name) && !reservedNames.has(name)),
				].sort(byName);
				for (const definition of declarations) {
					if (definition.exposure === "direct") direct.add(definition.name);
				}
				for (const [name] of indirect) if (direct.has(name)) indirect.delete(name);
				for (const connection of connections.values()) if (connection.state === "connected") updateIndirect(connection);
				publish();
				pi.setActiveTools([...active, ...[...direct].filter((name) => options.activateTool?.(name) ?? true)]);
			};

			const track = <T>(work: Promise<T>) => {
				pending.add(work);
				const done = () => pending.delete(work);
				void work.then(done, done);
				return work;
			};
			const refreshSnapshot = () => {
				snapshot = track(rebuild());
				return snapshot;
			};

			const manager: McpManager = {
				connections: () => [...connections.values()].sort((a, b) => byName(a.entry, b.entry)),
				notices: () => [...config.errors, ...overridden],
				logPath: log.path,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				projectOverride: (entry) => entry.scope === "global" && !!config.projectConfig,
				async update(entry, patch, local) {
					if (entry.scope === "extension") sessionEdits.set(entry.name, { ...sessionEdits.get(entry.name), ...patch });
					else {
						const compatibilityPath =
							entry.compatibility && !entry.override
								? entry.scope === "project"
									? config.projectConfig
									: config.globalConfig
								: undefined;
						const path =
							local || entry.compatibilityOverride
								? config.projectConfig
								: (entry.override ?? compatibilityPath ?? entry.source);
						if (!path) throw new Error("Trust the project before editing its MCP configuration");
						await updateMcpServerConfig(path, entry.name, patch, {
							override: local || !!entry.compatibilityOverride || compatibilityPath !== undefined,
						});
						config = await loadMcpConfig({ agentDir, cwd, projectTrusted, homedir: options.homedir });
					}
					await sync();
					await refreshSnapshot();
				},
				async reconnect(connection) {
					try {
						await connection.reconnect();
					} finally {
						await refreshSnapshot();
					}
				},
			};
			return {
				manager,
				snapshot: () => snapshot ?? refreshSnapshot(),
				section: () => section,
				label: (name) => labels.get(name),
				async discoveryReady(signal) {
					const relevant = [...connections.values()].filter(
						({ entry }) => entry.config.enabled !== false && possibleExposures(entry.config).has("deferred"),
					);
					if (!relevant.length) return;
					const deadline = AbortSignal.timeout(10_000);
					const lifetime = AbortSignal.any([closing.signal, deadline, ...(signal ? [signal] : [])]);
					try {
						await untilAborted(Promise.allSettled(relevant.map((connection) => settled.get(connection))), lifetime);
					} catch (error) {
						if (!deadline.aborted || closing.signal.aborted || signal?.aborted) throw error;
					}
				},
				async close() {
					closing.abort(new Error("MCP generation closed"));
					for (const connection of arrivals.keys()) finishArrival(connection, "MCP generation closed");
					for (const item of queue.splice(0)) item.done();
					listeners.clear();
					await Promise.allSettled([...connections.values()].map((connection) => connection.close()));
					await Promise.allSettled(pending);
					await output.close();
					try {
						await untilAborted(log.settled(), AbortSignal.timeout(500));
					} catch (error) {
						process.emitWarning(String(error));
					} finally {
						// Nothing is written into the agent directory after the generation's teardown returned.
						log.close();
					}
				},
				async registered(servers) {
					registrations = servers;
					await track(sync());
					if (!snapshot && !closing.signal.aborted) {
						if (config.errors.length) context.ui.notify(config.errors.join("\n"), "warning");
						pi.setActiveTools(discovery());
					}
				},
			};
		}
	};
}

type McpResourceClient = import("@earendil-works/pi-mcp").McpClient;

export default createMcpExtension();
