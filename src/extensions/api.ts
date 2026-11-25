import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRouteRequest, VirtualModelDefinition } from "../models/index.ts";
import { createEventBus, subscribeOwned } from "./event-bus.ts";
import { execExtensionCommand } from "./exec.ts";
import { errorMessage, isRecord } from "./helpers.ts";
import type { McpServers } from "./mcp-servers.ts";
import type { HostedExtensionRuntime } from "./runtime.ts";
import type {
	Extension,
	ExtensionAPI,
	ExtensionFlag,
	ExtensionVirtualModel,
	ProviderConfig,
	RegisteredMcpServer,
	RegisteredTool,
} from "./types.ts";

const markdownDefaults = ["user", "assistant", "assistant-thinking"] as const;

export function createExtensionAPI(
	extension: Extension,
	runtime: HostedExtensionRuntime,
	cwd: string,
	visibleMcp: McpServers,
	readFlag: (name: string) => ExtensionFlag | undefined,
	claimFlag: (name: string) => void,
) {
	const owner = extension.resolvedPath;
	const stagedMcp = visibleMcp.fork();
	const providerChanges: (() => void)[] = [];
	const subscriptions = new Set<() => void>();
	const pendingBus = new Set<() => void>();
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
	const changeProvider = (change: () => void) => {
		assertActive();
		if (state === "loading") providerChanges.push(change);
		else change();
	};
	const mcp = () => (state === "loading" ? stagedMcp : runtime.mcpServers);

	const api: ExtensionAPI = {
		on(event: string, handler: (...args: never[]) => unknown) {
			assertActive();
			type StoredHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];
			const entry: StoredHandler = async (...args) => (handler as (...args: unknown[]) => unknown)(...args);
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
			if (typeof tool.name !== "string" || !tool.name.trim() || !isRecord(tool.parameters)) {
				throw new Error("registerTool requires a named tool definition with an object parameter schema");
			}
			extension.tools.set(tool.name, {
				definition: tool as typeof tool & RegisteredTool["definition"],
				sourceInfo: extension.sourceInfo,
			});
			if (state === "active") {
				runtime.versions.tools++;
				runtime.refreshTools();
			}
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
					return handler(args, ctx);
				},
				getArgumentCompletions:
					getArgumentCompletions &&
					((prefix) => {
						assertActive();
						return getArgumentCompletions(prefix);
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
					return options.handler(ctx);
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
			if (!extension.flags.has(name)) return undefined;
			return state === "loading"
				? (runtime.baselineFlags.get(name) ?? (readFlag(name) ?? extension.flags.get(name))?.default)
				: runtime.flagValues.get(name);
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
				changeProvider(() => runtime.registerProvider(provider, config, owner));
			} else {
				if (typeof provider?.id !== "string" || !provider.id.trim()) throw new Error("Provider id must not be empty");
				changeProvider(() => runtime.registerNativeProvider(provider, owner));
			}
		},
		unregisterProvider(name) {
			changeProvider(() => runtime.unregisterProvider(name, owner));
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
					return model.route(request as ModelRouteRequest<TState>, runtime.createContext());
				},
			};
			changeProvider(() => runtime.registerVirtualModel(definition, owner));
		},
		unregisterVirtualModel(provider, id) {
			changeProvider(() => runtime.unregisterVirtualModel(provider, id, owner));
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
				if (state === "loading") {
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
				const attach = () => {
					dispose = runtime.trackEventBusSubscription(
						subscribeOwned(
							runtime.bus,
							channel,
							(data) => {
								// This generation's local subscribers already saw their factory's emission.
								if (replaying?.channel === channel && Object.is(replaying.data, data)) return;
								if (state === "active" && runtime.isActive()) return handler(data);
							},
							(name, error) => report(`events:${name}`, error),
						),
					);
					subscriptions.add(dispose);
				};
				if (state === "loading") pendingBus.add(attach);
				else attach();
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
		servers(): RegisteredMcpServer[] {
			return stagedMcp.owned(owner);
		},
		commit() {
			for (const attach of pendingBus) attach();
			for (const change of providerChanges) change();
			state = "active";
			providerChanges.length = 0;
			pendingBus.clear();
			localBus.clear();
		},
		emitPending() {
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
			for (const dispose of subscriptions) dispose();
			subscriptions.clear();
			providerChanges.length = 0;
			pendingEmits.length = 0;
			pendingBus.clear();
			localBus.clear();
		},
	};
}
