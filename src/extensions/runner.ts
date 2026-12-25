import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ModelRegistryContract as ModelRegistry } from "../models/index.ts";
import type { ResourceDiagnostic } from "../resources/index.ts";
import type { ReadonlySessionManager } from "../session/index.ts";
import type { KeybindingsConfig, ThemeContract as Theme } from "../ui/index.ts";
import { bindModelRegistry, createContexts, withRegistryOwner } from "./context.ts";
import type { ElicitationPolicy } from "./elicitation.ts";
import { errorMessage } from "./helpers.ts";
import { createEventReducers } from "./reducers.ts";
import { collectFirst, resolveCommands, resolveShortcuts } from "./registrations.ts";
import type { HostedExtensionRuntime, ProviderActions, ProviderRegistration } from "./runtime.ts";
import type {
	Extension,
	ExtensionActions,
	ExtensionContextActions,
	ExtensionError,
	ExtensionErrorListener,
	RegisteredTool,
	ExtensionRunner as RunnerContract,
	SessionShutdownEvent,
	ToolRenderers,
} from "./types.ts";
import { createRegisteredTool } from "./wrapper.ts";

export class ExtensionRunner implements RunnerContract {
	private readonly extensions: readonly Extension[];
	private readonly runtime: HostedExtensionRuntime;
	private readonly registry: ModelRegistry;
	private readonly listeners = new Set<ExtensionErrorListener>();
	private readonly reportedMcp = new Set<string>();
	private shortcutDiagnostics: ResourceDiagnostic[] = [];
	private readonly toolOwners = new Map<
		string,
		{ rank: number; extension: Extension; winners: Map<string, RegisteredTool> }
	>();
	private readonly tools = new Map<string, { rank: number; owner: string; registration: RegisteredTool }>();
	private readonly wrappedTools = new WeakMap<RegisteredTool, AgentTool>();
	private commands?: { version: number; values: ReturnType<typeof resolveCommands> };

	readonly bindCommandContext: ReturnType<typeof createContexts>["bindCommandContext"];
	readonly setUIContext: ReturnType<typeof createContexts>["setUIContext"];
	readonly getUIContext: ReturnType<typeof createContexts>["getUIContext"];
	readonly hasUI: ReturnType<typeof createContexts>["hasUI"];
	readonly createContext: ReturnType<typeof createContexts>["createContext"];
	readonly createToolContext: ReturnType<typeof createContexts>["createToolContext"];
	readonly createCommandContext: ReturnType<typeof createContexts>["createCommandContext"];
	readonly createReplacedSessionContext: ReturnType<typeof createContexts>["createReplacedSessionContext"];
	private readonly bindContext: ReturnType<typeof createContexts>["bindCore"];

	private modelPreparation?: Promise<void>;
	private executionScope?: <T>(run: () => T) => T;

	readonly emit: RunnerContract["emit"];
	readonly emitBoundary: RunnerContract["emitBoundary"];
	readonly emitCacheWarmingDecision: RunnerContract["emitCacheWarmingDecision"];
	readonly emitMessageEnd: RunnerContract["emitMessageEnd"];
	readonly emitToolResult: RunnerContract["emitToolResult"];
	readonly emitToolCall: RunnerContract["emitToolCall"];
	readonly emitUserBash: RunnerContract["emitUserBash"];
	readonly emitContext: RunnerContract["emitContext"];
	readonly emitBeforeProviderRequest: RunnerContract["emitBeforeProviderRequest"];
	readonly emitBeforeProviderHeaders: RunnerContract["emitBeforeProviderHeaders"];
	readonly emitBeforeAgentStart: RunnerContract["emitBeforeAgentStart"];
	readonly emitResourcesDiscover: RunnerContract["emitResourcesDiscover"];
	readonly emitInput: RunnerContract["emitInput"];

	constructor(
		extensions: readonly Extension[],
		runtime: HostedExtensionRuntime,
		cwd: string,
		sessionManager: ReadonlySessionManager,
		modelRegistry: ModelRegistry,
		options?: { getTheme?: () => Theme },
	) {
		this.extensions = [...extensions];
		this.runtime = runtime;
		this.registry = modelRegistry;
		const registries = new Map<string | undefined, ModelRegistry>();
		runtime.modelRegistryFor = (owner) => {
			runtime.assertActive();
			let registry = registries.get(owner);
			if (!registry) {
				registry = bindModelRegistry(modelRegistry, runtime, owner);
				registries.set(owner, registry);
			}
			return registry;
		};
		for (const [rank, extension] of this.extensions.entries()) {
			this.toolOwners.set(extension.resolvedPath, { rank, extension, winners: new Map() });
			for (const name of extension.tools.keys()) this.updateTool(extension.resolvedPath, name);
		}
		runtime.toolChanged = (owner, name) => this.updateTool(owner, name);
		const contexts = createContexts(
			runtime,
			cwd,
			sessionManager,
			(type, prompt) => {
				if (!this.active) return;
				void this.emit({ type, reason: "ui_prompt", ...prompt }).catch((error: unknown) => {
					this.emitError({ extensionPath: "<extensions>", event: type, error: errorMessage(error) });
				});
			},
			options?.getTheme,
		);
		this.bindContext = contexts.bindCore;
		this.bindCommandContext = contexts.bindCommandContext;
		this.setUIContext = contexts.setUIContext;
		this.getUIContext = contexts.getUIContext;
		this.hasUI = contexts.hasUI;
		this.createContext = contexts.createContext;
		this.createToolContext = contexts.createToolContext;
		this.createCommandContext = contexts.createCommandContext;
		this.createReplacedSessionContext = contexts.createReplacedSessionContext;

		const events = createEventReducers(
			this.extensions,
			this.createContext,
			(error) => this.emitError(error),
			runtime.assertActive,
			(context, owner) => withRegistryOwner(context, runtime, owner),
			(run) => this.runInScope(run),
		);
		this.emit = events.emit;
		this.emitBoundary = events.emitBoundary;
		this.emitCacheWarmingDecision = events.emitCacheWarmingDecision;
		this.emitMessageEnd = events.emitMessageEnd;
		this.emitToolResult = events.emitToolResult;
		this.emitToolCall = events.emitToolCall;
		this.emitUserBash = events.emitUserBash;
		this.emitContext = events.emitContext;
		this.emitBeforeProviderRequest = events.emitBeforeProviderRequest;
		this.emitBeforeProviderHeaders = events.emitBeforeProviderHeaders;
		this.emitBeforeAgentStart = events.emitBeforeAgentStart;
		this.emitResourcesDiscover = events.emitResourcesDiscover;
		this.emitInput = events.emitInput;
		runtime.reportError = (error) => this.emitError(error);
	}

	setExecutionScope(scope: (<T>(run: () => T) => T) | undefined): void {
		this.runtime.assertActive();
		this.executionScope = scope;
	}

	runInScope<T>(run: () => T): T {
		return this.executionScope ? this.executionScope(run) : run();
	}

	bindCore(actions: ExtensionActions, context: ExtensionContextActions, providerActions: ProviderActions = {}): void {
		this.runtime.assertActive();
		let refreshScheduled = false;
		const flushTools = () => {
			if (!refreshScheduled) return;
			refreshScheduled = false;
			if (!this.active) return;
			try {
				actions.refreshTools();
			} catch (error) {
				this.emitError({ extensionPath: "<extensions>", event: "refresh_tools", error: errorMessage(error) });
			}
		};
		const refreshTools = () => {
			if (refreshScheduled) return;
			refreshScheduled = true;
			queueMicrotask(flushTools);
		};
		Object.assign(this.runtime, actions, {
			refreshTools,
			getActiveTools: () => {
				flushTools();
				return actions.getActiveTools();
			},
			getAllTools: () => {
				flushTools();
				return actions.getAllTools();
			},
			setActiveTools: (names: string[]) => {
				flushTools();
				actions.setActiveTools(names);
			},
			createContext: this.createContext,
		});
		this.bindContext(context);
		this.runtime.mcpServers.setChangeListener(() => {
			void this.emit({ type: "mcp_servers_change", servers: this.runtime.mcpServers.list() }).catch(
				(error: unknown) => {
					this.emitError({ extensionPath: "<extensions>", event: "mcp_servers_change", error: errorMessage(error) });
				},
			);
			this.reportUnhandledMcpServers();
		});
		const registry = this.registry;
		const unregister = providerActions.unregisterProvider ?? ((name: string) => registry.unregisterProvider(name));
		const applyProvider = (name: string, registration: ProviderRegistration) => {
			if (registration.kind === "native") {
				if (providerActions.registerNativeProvider) providerActions.registerNativeProvider(registration.provider);
				else registry.registerProvider(registration.provider);
			} else {
				if (providerActions.registerProvider) providerActions.registerProvider(name, registration.config);
				else registry.registerProvider(name, registration.config);
			}
		};
		this.runtime.providers.bind(
			(name, next, previous) => {
				if (!next) {
					unregister(name);
					return;
				}
				// The registry merges legacy updates. Remove the outgoing owner's config before promoting a different owner.
				if (previous?.value.kind === "legacy" && next.value.kind === "legacy" && previous.owner !== next.owner) {
					unregister(name);
					try {
						applyProvider(name, next.value);
					} catch (error) {
						try {
							applyProvider(name, previous.value);
						} catch (rollbackError) {
							throw new AggregateError([error, rollbackError], `Could not replace or restore provider "${name}"`);
						}
						throw error;
					}
					return;
				}
				applyProvider(name, next.value);
			},
			(owner, error) => this.reportRegistrationError(owner, "register_provider", error),
		);
		this.runtime.virtualModels.bind(
			(key, registration) => {
				const definition = registration?.value;
				if (definition) {
					if (providerActions.registerVirtualModel) providerActions.registerVirtualModel(definition);
					else registry.registerVirtualModel(definition);
				} else {
					const [provider, id]: string[] = JSON.parse(key);
					if (provider === undefined || id === undefined) throw new Error("Invalid virtual model registration key");
					if (providerActions.unregisterVirtualModel) providerActions.unregisterVirtualModel(provider, id);
					else registry.unregisterVirtualModel(provider, id);
				}
			},
			(owner, error) => this.reportRegistrationError(owner, "register_virtual_model", error),
		);
	}

	private reportRegistrationError(owner: string, event: string, error: unknown): void {
		this.emitError({
			extensionPath: this.extensions.find(({ resolvedPath }) => resolvedPath === owner)?.path ?? owner,
			event,
			error: errorMessage(error),
			stack: error instanceof Error ? error.stack : undefined,
		});
	}

	private get active(): boolean {
		return this.runtime.isActive();
	}

	invalidate(message?: string): void {
		this.runtime.invalidate(message);
		this.listeners.clear();
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.runtime.assertActive();
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	emitError(error: ExtensionError): void {
		if (!this.active) return;
		if (!this.listeners.size) {
			console.error(`${error.extensionPath} (${error.event}): ${error.error}`);
			return;
		}
		for (const listener of [...this.listeners]) {
			try {
				listener(error);
			} catch (failure) {
				console.error("Extension error listener failed", failure);
			}
		}
	}

	reportUnhandledMcpServers(): void {
		if (this.hasHandlers("mcp_servers_change")) return;
		for (const { name, extensionPath, config } of this.runtime.mcpServers.list()) {
			if (config.enabled === false || this.reportedMcp.has(name)) continue;
			this.reportedMcp.add(name);
			this.emitError({
				extensionPath,
				event: "mcp_servers_change",
				error: `No extension is available to connect MCP server "${name}".`,
			});
		}
	}

	getExtensionPaths(): string[] {
		return this.extensions.filter((extension) => !extension.hidden).map((extension) => extension.path);
	}

	setElicitationPolicy(policy: ElicitationPolicy): void {
		this.runtime.elicitationPolicy = policy;
	}

	prepareModelRequests(): Promise<void> {
		this.modelPreparation ??= Promise.all(
			[...this.runtime.modelPreparers.values()].map((prepare) => this.runInScope(prepare)),
		).then(() => undefined);
		return this.modelPreparation;
	}

	private updateTool(owner: string, name: string): void {
		const entry = this.toolOwners.get(owner);
		const registration = entry?.extension.tools.get(name);
		const previous = this.tools.get(name);
		if (!entry) return;
		if (!registration) {
			if (previous?.owner !== owner) return;
			entry.winners.delete(name);
			this.tools.delete(name);
			for (const [candidate, { extension }] of this.toolOwners) {
				if (!extension.tools.has(name)) continue;
				this.updateTool(candidate, name);
				break;
			}
			return;
		}
		if (previous && previous.rank < entry.rank) return;
		if (previous && previous.rank !== entry.rank) this.toolOwners.get(previous.owner)?.winners.delete(name);
		entry.winners.set(name, registration);
		this.tools.set(name, { rank: entry.rank, owner, registration });
	}

	getAllRegisteredTools() {
		return [...this.toolOwners.values()].flatMap(({ extension, winners }) =>
			[...extension.tools.keys()].flatMap((name) => winners.get(name) ?? []),
		);
	}

	getToolDefinition(name: string) {
		return this.tools.get(name)?.registration.definition;
	}

	wrapTool(tool: RegisteredTool): AgentTool {
		let wrapped = this.wrappedTools.get(tool);
		if (!wrapped) {
			wrapped = createRegisteredTool(tool, this);
			this.wrappedTools.set(tool, wrapped);
		}
		return wrapped;
	}

	getFlags() {
		return collectFirst(this.extensions, (extension) => extension.flags);
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.assertActive();
		this.runtime.baselineFlags.set(name, value);
		this.runtime.flagValues.set(name, value);
	}

	getFlagValues() {
		return new Map(this.runtime.flagValues);
	}

	getShortcuts(resolvedKeybindings: KeybindingsConfig) {
		const { shortcuts, diagnostics } = resolveShortcuts(this.extensions, resolvedKeybindings);
		this.shortcutDiagnostics = diagnostics;
		return shortcuts;
	}

	getShortcutDiagnostics() {
		return [...this.shortcutDiagnostics];
	}

	hasHandlers(eventType: string): boolean {
		return this.extensions.some(({ handlers }) => handlers.has(eventType));
	}

	getMessageRenderer(customType: string) {
		for (const extension of this.extensions) {
			const renderer = extension.messageRenderers.get(customType);
			if (renderer) return renderer;
		}
	}

	getEntryRenderer(customType: string) {
		for (const extension of this.extensions) {
			const renderer = extension.entryRenderers?.get(customType);
			if (renderer) return renderer;
		}
	}

	getMarkdownTransformers() {
		return this.extensions.flatMap(({ markdownTransformer: registration }) =>
			registration
				? [
						(...args: Parameters<typeof registration.transformer>) =>
							registration.messageTypes.has(args[1].messageType) ? registration.transformer(...args) : args[0],
					]
				: [],
		);
	}

	resolveToolRenderers(name: string, base: () => ToolRenderers | undefined): ToolRenderers | undefined {
		const resolvers = this.extensions.flatMap(({ path, toolRenderers }) =>
			(toolRenderers ?? []).map((resolver) => ({ path, resolver })),
		);
		const resolve = (index: number): ToolRenderers | undefined => {
			const registration = resolvers[index];
			if (!registration) return base();
			const next = () => resolve(index + 1);
			try {
				return registration.resolver(name, next);
			} catch (error) {
				this.emitError({ extensionPath: registration.path, event: "tool_renderer", error: errorMessage(error) });
				return next();
			}
		};
		return resolve(0);
	}

	getModelRegistry() {
		return this.registry;
	}

	private commandCatalog() {
		const version = this.runtime.versions.commands;
		if (this.commands?.version !== version) this.commands = { version, values: resolveCommands(this.extensions) };
		return this.commands.values;
	}

	getRegisteredCommands() {
		return [...this.commandCatalog().values()];
	}

	getCommandDiagnostics(): ResourceDiagnostic[] {
		return this.getRegisteredCommands()
			.filter(({ name, invocationName }) => name !== invocationName)
			.map(({ name, invocationName, sourceInfo }) => ({
				type: "warning",
				path: sourceInfo.path,
				message: `Extension command "/${name}" is available as "/${invocationName}".`,
			}));
	}

	getCommand(name: string) {
		return this.commandCatalog().get(name);
	}

	shutdown(): void {
		this.createContext().shutdown();
	}

	getActiveTools(): string[] {
		this.runtime.assertActive();
		return this.runtime.getActiveTools();
	}
}

export async function emitSessionShutdownEvent(runner: RunnerContract, event: SessionShutdownEvent): Promise<boolean> {
	if (!runner.hasHandlers(event.type)) return false;
	await runner.emit(event);
	return true;
}
