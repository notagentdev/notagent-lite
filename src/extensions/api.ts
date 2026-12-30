import type { Provider } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import type { ModelRouteRequest, VirtualModelDefinition } from "../models/index.ts";
import { withRegistryOwner } from "./context.ts";
import type { ElicitationPolicy } from "./elicitation.ts";
import { createEventBus, subscribeOwned } from "./event-bus.ts";
import { execExtensionCommand } from "./exec.ts";
import { extensionSource } from "./execution.ts";
import { errorMessage, isRecord } from "./helpers.ts";
import type { McpServers } from "./mcp-servers.ts";
import type { HostedExtensionRuntime } from "./runtime.ts";
import type {
	EventBus,
	Extension,
	ExtensionAPI,
	ExtensionFlag,
	ExtensionVirtualModel,
	PendingNamespace,
	ProviderConfig,
	RegisteredMcpServer,
	RegisteredTool,
	ToolDefinition,
} from "./types.ts";

// Host facilities used by built-ins without extending pi's public API contract.
export interface HostedToolRegistration extends ExtensionAPI {
	replaceRegisteredTools<TParams extends TSchema, TDetails, TState>(
		tools: readonly ToolDefinition<TParams, TDetails, TState>[],
	): void;
	prepareModelRequests(prepare: () => Promise<void>): void;
	/** The hooks around requests of MCP servers for user input. */
	elicitationPolicy(): ElicitationPolicy | undefined;
}

const markdownDefaults = ["user", "assistant", "assistant-thinking"] as const;

export function createExtensionAPI(
	extension: Extension,
	runtime: HostedExtensionRuntime,
	cwd: string,
	visibleMcp: McpServers,
	readFlag: (name: string) => ExtensionFlag | undefined,
	claimFlag: (name: string) => void,
	resolveFlag?: (name: string, flag: ExtensionFlag) => boolean | string | undefined,
) {
	const owner = extension.resolvedPath;
	const stagedMcp = visibleMcp.fork();
	const providers = new Map<string, Provider | ProviderConfig>();
	const virtualModels = new Map<string, VirtualModelDefinition>();
	const subscriptions = new Set<() => void>();
	const pendingBus = new Set<(bus: EventBus) => void>();
	let trustBus: EventBus | undefined;
	const pendingEmits: { channel: string; data: unknown }[] = [];
	let replaying: (typeof pendingEmits)[number] | undefined;
	let state: "loading" | "active" | "discarded" = "loading";

	const assertActive = () => {
		runtime.assertActive();
		if (state === "discarded") throw new Error(`Extension "${extension.path}" was discarded and its API is stale.`);
	};
	const report = (event: string, error: unknown) => {
		runtime.reportError({
			extensionPath: extension.path,
			event,
			error: errorMessage(error),
			stack: error instanceof Error ? error.stack : undefined,
		});
	};
	const localBus = createEventBus((channel, error) => report(`events:${channel}`, error));
	const forwardMessage = (event: string, result: unknown) => {
		Promise.resolve(result).catch((error) => report(event, error));
	};
	const stagedNamespaces = new Map<string, PendingNamespace>();
	const ownedNamespaces = new Map<string, PendingNamespace>();
	const mcp = () => (state === "loading" ? stagedMcp : runtime.mcpServers);

	function registration<TParams extends TSchema, TDetails, TState>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): RegisteredTool {
		if (typeof tool.name !== "string" || !tool.name.trim() || !isRecord(tool.parameters)) {
			throw new Error("registerTool requires a named tool definition with an object parameter schema");
		}
		return { definition: tool as typeof tool & RegisteredTool["definition"], sourceInfo: extension.sourceInfo, owner };
	}

	const api: HostedToolRegistration = {
		on(event: string, handler: (...args: never[]) => unknown) {
			assertActive();
			type StoredHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];
			const entry: StoredHandler = async (...args) =>
				extensionSource.run(extension.path, () => (handler as (...args: unknown[]) => unknown)(...args));
			const handlers = extension.handlers.get(event) ?? [];
			handlers.push(entry);
			extension.handlers.set(event, handlers);
			return () => {
				assertActive();
				const index = handlers.indexOf(entry);
				if (index >= 0) handlers.splice(index, 1);
				if (!handlers.length && extension.handlers.get(event) === handlers) extension.handlers.delete(event);
			};
		},
		registerTool(tool) {
			assertActive();
			const entry = registration(tool);
			extension.tools.set(tool.name, entry);
			if (state === "active") {
				runtime.toolChanged(owner, tool.name);
				runtime.refreshTools();
			}
		},
		replaceRegisteredTools(tools) {
			assertActive();
			const entries = tools.map((tool) => {
				const previous = extension.tools.get(tool.name);
				return [tool.name, previous && Object.is(previous.definition, tool) ? previous : registration(tool)] as const;
			});
			const changed = new Set([...extension.tools.keys(), ...entries.map(([name]) => name)]);
			extension.tools.clear();
			for (const [name, entry] of entries) extension.tools.set(name, entry);
			if (state === "active") {
				for (const name of changed) runtime.toolChanged(owner, name);
				runtime.refreshTools();
			}
		},
		prepareModelRequests(prepare) {
			assertActive();
			if (state !== "active") throw new Error("Model request preparation requires an active extension");
			runtime.modelPreparers.set(owner, prepare);
		},
		elicitationPolicy() {
			assertActive();
			return runtime.elicitationPolicy;
		},
		registerCommand(name, options) {
			assertActive();
			if (typeof name !== "string" || !name.length) throw new Error("Extension command must have a non-empty name");
			if (typeof options?.handler !== "function") throw new Error(`Extension command "/${name}" must define handler()`);
			const { handler, getArgumentCompletions } = options;
			extension.commands.set(name, {
				...options,
				name,
				sourceInfo: extension.sourceInfo,
				handler: (args, ctx) => {
					assertActive();
					return extensionSource.run(extension.path, () => handler(args, withRegistryOwner(ctx, runtime, owner)));
				},
				getArgumentCompletions:
					getArgumentCompletions &&
					((prefix) => {
						assertActive();
						return extensionSource.run(extension.path, () => getArgumentCompletions(prefix));
					}),
			});
			if (state === "active") runtime.versions.commands++;
		},
		registerShortcut(shortcut, options) {
			assertActive();
			const key = shortcut.toLowerCase() as typeof shortcut;
			extension.shortcuts.set(key, {
				...options,
				shortcut,
				extensionPath: extension.path,
				handler(ctx) {
					assertActive();
					return extensionSource.run(extension.path, () => options.handler(ctx));
				},
			});
		},
		registerFlag(name, options) {
			assertActive();
			if (
				!["boolean", "string"].includes(options.type) ||
				(options.default !== undefined && typeof options.default !== options.type)
			) {
				throw new Error(`Invalid default for flag "${name}": expected ${options.type}`);
			}
			extension.flags.set(name, { ...options, name, extensionPath: extension.path });
			if (state === "active") claimFlag(name);
		},
		getFlag(name) {
			assertActive();
			const ownFlag = extension.flags.get(name);
			if (!ownFlag) return undefined;
			if (state !== "loading") return runtime.flagValues.get(name);
			const flag = readFlag(name) ?? ownFlag;
			return runtime.baselineFlags.get(name) ?? resolveFlag?.(name, flag) ?? flag.default;
		},
		registerMessageRenderer(customType, renderer) {
			assertActive();
			extension.messageRenderers.set(customType, (message, options, theme) => {
				assertActive();
				return renderer(message as Parameters<typeof renderer>[0], options, theme);
			});
		},
		registerEntryRenderer(customType, renderer) {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, (entry, options, theme) => {
				assertActive();
				return renderer(entry as Parameters<typeof renderer>[0], options, theme);
			});
		},
		registerMarkdownTransformer(transformer, options) {
			assertActive();
			extension.markdownTransformer = {
				transformer: (text, context) => {
					assertActive();
					return transformer(text, context);
				},
				messageTypes: new Set(options?.messageTypes ?? markdownDefaults),
			};
		},
		registerToolRenderer(resolver) {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push((name, next) => {
				assertActive();
				return resolver(name, next);
			});
		},
		sendMessage: (...args) => {
			assertActive();
			forwardMessage("send_message", runtime.sendMessage(...args));
		},
		sendUserMessage: (...args) => {
			assertActive();
			forwardMessage("send_user_message", runtime.sendUserMessage(...args));
		},
		appendEntry: (...args) => {
			assertActive();
			runtime.appendEntry(...args);
		},
		setSessionName: (...args) => {
			assertActive();
			runtime.setSessionName(...args);
		},
		getSessionName: () => {
			assertActive();
			return runtime.getSessionName();
		},
		setLabel: (...args) => {
			assertActive();
			runtime.setLabel(...args);
		},
		exec: (...args) => {
			assertActive();
			return execExtensionCommand(cwd, ...args);
		},
		getActiveTools: () => {
			assertActive();
			return runtime.getActiveTools();
		},
		registerPendingNamespace(namespace, ready) {
			assertActive();
			const name = namespace.name;
			if (!name.trim()) throw new Error("A pending namespace needs a name");
			const entry: PendingNamespace = { namespace: { ...namespace }, ready: ready.then(() => undefined) };
			(state === "loading" ? stagedNamespaces : runtime.pendingNamespaces).set(name, entry);
			ownedNamespaces.set(name, entry);
			const end = () => {
				if (ownedNamespaces.get(name) === entry) ownedNamespaces.delete(name);
				if (stagedNamespaces.get(name) === entry) stagedNamespaces.delete(name);
				if (runtime.pendingNamespaces.get(name) === entry) runtime.pendingNamespaces.delete(name);
			};
			entry.ready.then(end, end);
		},
		getPendingNamespaces() {
			assertActive();
			return [...new Map([...runtime.pendingNamespaces, ...stagedNamespaces]).values()];
		},
		getAllTools: () => {
			assertActive();
			return runtime.getAllTools();
		},
		getSettings: () => {
			assertActive();
			return runtime.getSettings();
		},
		setActiveTools: (...args) => {
			assertActive();
			runtime.setActiveTools(...args);
		},
		getCommands: () => {
			assertActive();
			return runtime.getCommands();
		},
		setModel: (...args) => {
			assertActive();
			return runtime.setModel(...args);
		},
		getThinkingLevel: () => {
			assertActive();
			return runtime.getThinkingLevel();
		},
		setThinkingLevel: (...args) => {
			assertActive();
			runtime.setThinkingLevel(...args);
		},
		registerProvider(provider: Provider | string, config?: ProviderConfig) {
			assertActive();
			if (typeof provider === "string") {
				if (!provider.trim()) throw new Error("Provider id must not be empty");
				if (!config) throw new Error("Provider config is required when registering by name");
				if (state === "active") runtime.registerProvider(provider, config, owner);
				else {
					const previous = providers.get(provider);
					const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
					providers.set(provider, { ...(previous && !("id" in previous) ? previous : undefined), ...defined });
				}
			} else {
				if (typeof provider?.id !== "string" || !provider.id.trim()) throw new Error("Provider id must not be empty");
				if (state === "active") runtime.registerNativeProvider(provider, owner);
				else providers.set(provider.id, provider);
			}
		},
		unregisterProvider(name) {
			assertActive();
			if (state === "active") runtime.unregisterProvider(name, owner);
			else providers.delete(name);
		},
		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertActive();
			if (!model.provider?.trim() || !model.id?.trim() || typeof model.route !== "function") {
				throw new Error("registerVirtualModel requires a provider, id and route");
			}
			const definition: VirtualModelDefinition = {
				...model,
				route(request) {
					assertActive();
					return model.route(request as ModelRouteRequest<TState>, runtime.createContext(owner));
				},
			};
			if (state === "active") runtime.registerVirtualModel(definition, owner);
			else virtualModels.set(JSON.stringify([model.provider, model.id]), definition);
		},
		unregisterVirtualModel(provider, id) {
			assertActive();
			if (state === "active") runtime.unregisterVirtualModel(provider, id, owner);
			else virtualModels.delete(JSON.stringify([provider, id]));
		},
		registerMcpServer(name, config) {
			assertActive();
			mcp().register({ name, config, extensionPath: extension.path }, owner);
		},
		unregisterMcpServer(name) {
			assertActive();
			mcp().unregister(name, owner);
		},
		getMcpServers() {
			assertActive();
			return mcp().list();
		},
		events: {
			emit(channel, data) {
				assertActive();
				if (trustBus) {
					trustBus.emit(channel, data);
				} else if (state === "loading") {
					pendingEmits.push({ channel, data });
					localBus.emit(channel, data);
				} else {
					runtime.bus.emit(channel, data);
				}
			},
			on(channel, handler) {
				assertActive();
				let dispose: (() => void) | undefined;
				const localDispose = state === "loading" ? localBus.on(channel, handler) : undefined;
				const attach = (bus: EventBus) => {
					dispose = runtime.trackEventBusSubscription(
						subscribeOwned(
							bus,
							channel,
							(data) => {
								// This generation's local subscribers already saw their factory's emission.
								if (replaying?.channel === channel && Object.is(replaying.data, data)) return;
								if (runtime.isActive() && (state === "active" || trustBus === bus))
									return extensionSource.run(extension.path, () => handler(data));
							},
							(name, error) => report(`events:${name}`, error),
						),
					);
					subscriptions.add(dispose);
				};
				if (state === "loading") {
					pendingBus.add(attach);
					if (trustBus) attach(trustBus);
				} else attach(runtime.bus);
				return () => {
					assertActive();
					pendingBus.delete(attach);
					localDispose?.();
					if (dispose) {
						dispose();
						subscriptions.delete(dispose);
					}
				};
			},
		},
	};

	return {
		api,
		providers,
		virtualModels,
		servers(): RegisteredMcpServer[] {
			return stagedMcp.owned(owner);
		},
		shareTrustBus(bus: EventBus) {
			trustBus = bus;
			for (const attach of pendingBus) attach(bus);
			return () => {
				trustBus = undefined;
				for (const dispose of subscriptions) dispose();
				subscriptions.clear();
			};
		},
		commit() {
			for (const attach of pendingBus) attach(runtime.bus);
			for (const [id, provider] of providers) {
				if ("id" in provider) runtime.registerNativeProvider(provider, owner);
				else runtime.registerProvider(id, provider, owner);
			}
			for (const model of virtualModels.values()) runtime.registerVirtualModel(model, owner);
			for (const [name, entry] of stagedNamespaces) runtime.pendingNamespaces.set(name, entry);
			stagedNamespaces.clear();
			state = "active";
			pendingBus.clear();
			localBus.clear();
		},
		emitPending() {
			providers.clear();
			virtualModels.clear();
			for (const event of pendingEmits.splice(0)) {
				replaying = event;
				try {
					runtime.bus.emit(event.channel, event.data);
				} catch (error) {
					report(`events:${event.channel}`, error);
				} finally {
					replaying = undefined;
				}
			}
		},
		discard() {
			state = "discarded";
			for (const [name, entry] of ownedNamespaces)
				if (runtime.pendingNamespaces.get(name) === entry) runtime.pendingNamespaces.delete(name);
			ownedNamespaces.clear();
			stagedNamespaces.clear();
			for (const dispose of subscriptions) dispose();
			subscriptions.clear();
			providers.clear();
			virtualModels.clear();
			pendingEmits.length = 0;
			pendingBus.clear();
			localBus.clear();
		},
	};
}
