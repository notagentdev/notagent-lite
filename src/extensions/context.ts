import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRegistry, ProviderConfigInput } from "../models/types.ts";
import { normalizeBuildSystemPromptOptions } from "../resources/index.ts";
import type { ReadonlySessionManager } from "../session/types.ts";
import type { Theme } from "../ui/types.ts";
import { type HostedExtensionRuntime, notInitialized } from "./runtime.ts";
import type {
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionMode,
	ExtensionToolContext,
	ExtensionUIContext,
	ReplacedSessionContext,
	UIPromptKind,
} from "./types.ts";

export function withRegistryOwner<T extends ExtensionContext>(
	context: T,
	runtime: HostedExtensionRuntime,
	owner: string,
): T {
	const descriptors = Object.getOwnPropertyDescriptors(context);
	const owned = Object.create(Object.getPrototypeOf(context), {
		...descriptors,
		modelRegistry: { configurable: true },
	});
	return Object.defineProperty(owned, "modelRegistry", {
		get: () => runtime.modelRegistryFor(owner),
		enumerable: true,
	});
}

export function bindModelRegistry(
	registry: ModelRegistry,
	runtime: HostedExtensionRuntime,
	owner?: string,
): ModelRegistry {
	const requireOwner = () => {
		if (owner === undefined) throw new Error("Model registry mutation requires an extension owner");
		return owner;
	};
	const mutations = {
		registerProvider(provider: string | Provider, config?: ProviderConfigInput) {
			const path = requireOwner();
			if (typeof provider !== "string") return runtime.registerNativeProvider(provider, path);
			if (!config) throw new Error(`Provider "${provider}" requires a configuration`);
			runtime.registerProvider(provider, config, path);
		},
		unregisterProvider: (provider: string) => runtime.unregisterProvider(provider, requireOwner()),
		registerVirtualModel: (definition: Parameters<ModelRegistry["registerVirtualModel"]>[0]) =>
			runtime.registerVirtualModel(
				{
					...definition,
					route: (request) => {
						runtime.assertActive();
						return definition.route(request);
					},
				},
				requireOwner(),
			),
		unregisterVirtualModel: (provider: string, id: string) =>
			runtime.unregisterVirtualModel(provider, id, requireOwner()),
	};
	const methods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
	const get = (target: ModelRegistry, key: PropertyKey) => {
		runtime.assertActive();
		const method: unknown = Object.hasOwn(mutations, key) ? Reflect.get(mutations, key) : Reflect.get(target, key);
		if (typeof method !== "function") return method;
		let guarded = methods.get(key);
		if (!guarded) {
			guarded = (...args) => {
				runtime.assertActive();
				return Reflect.apply(method, target, args);
			};
			methods.set(key, guarded);
		}
		return guarded;
	};
	return new Proxy(registry, {
		get,
		getOwnPropertyDescriptor(target, key) {
			const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
			if (descriptor && typeof descriptor.value === "function") {
				return { ...descriptor, value: get(target, key) };
			}
			return descriptor;
		},
		set: () => false,
		defineProperty: () => false,
		deleteProperty: () => false,
	});
}

function noop(): undefined {
	return undefined;
}

function uninitializedTheme(): never {
	throw new Error("Theme not initialized");
}

export function createNoopUI(getTheme: () => Theme = uninitializedTheme): ExtensionUIContext {
	return {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: noop,
		onTerminalInput: () => noop,
		setStatus: noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		// The compatibility signature omits the undefined result used when a mode has no custom UI.
		custom: async <T>() => undefined as T,
		pasteToEditor: noop,
		setEditorText: noop,
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: noop,
		setEditorComponent: noop,
		getEditorComponent: noop,
		get theme() {
			return getTheme();
		},
		getAllThemes: () => [],
		getTheme: noop,
		setTheme: () => ({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		setToolsExpanded: noop,
	};
}

type Prompt = { kind: UIPromptKind; title?: string };

function guardUI(
	getUI: () => ExtensionUIContext,
	assertActive: () => void,
	trackSubscription: (dispose: () => void) => () => void,
	wrapPrompt: <T>(prompt: Prompt, action: () => Promise<T>) => Promise<T>,
): ExtensionUIContext {
	return {
		select: (...args) => wrapPrompt({ kind: "select", title: args[0] }, () => getUI().select(...args)),
		confirm: (...args) => wrapPrompt({ kind: "confirm", title: args[0] }, () => getUI().confirm(...args)),
		input: (...args) => wrapPrompt({ kind: "input", title: args[0] }, () => getUI().input(...args)),
		editor: (...args) => wrapPrompt({ kind: "editor", title: args[0] }, () => getUI().editor(...args)),
		custom: (factory, options) => wrapPrompt({ kind: "custom" }, () => getUI().custom(factory, options)),
		notify: (...args) => getUI().notify(...args),
		onTerminalInput: (handler) => {
			const unsubscribe = trackSubscription(
				getUI().onTerminalInput((data) => {
					assertActive();
					return handler(data);
				}),
			);
			return () => {
				assertActive();
				unsubscribe();
			};
		},
		setStatus: (...args) => getUI().setStatus(...args),
		setWorkingMessage: (...args) => getUI().setWorkingMessage(...args),
		setWorkingVisible: (...args) => getUI().setWorkingVisible(...args),
		setWorkingIndicator: (...args) => getUI().setWorkingIndicator(...args),
		setHiddenThinkingLabel: (...args) => getUI().setHiddenThinkingLabel(...args),
		setWidget: (key, content, options) => {
			const ui = getUI();
			if (typeof content === "function") ui.setWidget(key, content, options);
			else ui.setWidget(key, content, options);
		},
		setFooter: (...args) => getUI().setFooter(...args),
		setHeader: (...args) => getUI().setHeader(...args),
		setTitle: (...args) => getUI().setTitle(...args),
		pasteToEditor: (...args) => getUI().pasteToEditor(...args),
		setEditorText: (...args) => getUI().setEditorText(...args),
		getEditorText: () => getUI().getEditorText(),
		addAutocompleteProvider: (...args) => getUI().addAutocompleteProvider(...args),
		setEditorComponent: (...args) => getUI().setEditorComponent(...args),
		getEditorComponent: () => {
			const factory = getUI().getEditorComponent();
			return (
				factory &&
				((...args) => {
					assertActive();
					return factory(...args);
				})
			);
		},
		get theme() {
			return getUI().theme;
		},
		getAllThemes: () => getUI().getAllThemes(),
		getTheme: (...args) => getUI().getTheme(...args),
		setTheme: (...args) => getUI().setTheme(...args),
		getToolsExpanded: () => getUI().getToolsExpanded(),
		setToolsExpanded: (...args) => getUI().setToolsExpanded(...args),
	};
}

export function createContexts(
	runtime: HostedExtensionRuntime,
	cwd: string,
	sessionManager: ReadonlySessionManager,
	emitPrompt: (type: "ui_prompt_start" | "ui_prompt_end", prompt: Prompt) => void,
	getTheme?: () => Theme,
) {
	const check = runtime.assertActive;
	let mode: ExtensionMode = "print";
	let modeUI: ExtensionUIContext | undefined;
	const noopUI = createNoopUI(() => modeUI?.theme ?? getTheme?.() ?? uninitializedTheme());
	let actions: ExtensionContextActions | undefined;
	let command: ExtensionCommandContextActions | undefined;
	let prompts = 0;
	let outerPrompt: Prompt | undefined;
	const bound = () => {
		check();
		return actions ?? notInitialized();
	};
	const hasModeUI = () => !!modeUI && (mode === "tui" || mode === "rpc");
	const hasUI = () => {
		check();
		return hasModeUI();
	};

	function notifyPrompt(type: "ui_prompt_start" | "ui_prompt_end", prompt: Prompt) {
		queueMicrotask(() => {
			emitPrompt(type, prompt);
		});
	}

	const ui = guardUI(
		() => {
			check();
			return hasModeUI() && modeUI ? modeUI : noopUI;
		},
		check,
		runtime.trackEventBusSubscription,
		(prompt, action) => {
			if (!hasUI()) return action();
			if (prompts++ === 0) {
				outerPrompt = prompt;
				notifyPrompt("ui_prompt_start", prompt);
			}
			const finish = () => {
				if (--prompts !== 0 || !outerPrompt) return;
				notifyPrompt("ui_prompt_end", outerPrompt);
				outerPrompt = undefined;
			};
			try {
				return action().finally(finish);
			} catch (error) {
				finish();
				throw error;
			}
		},
	);

	function createContext(owner?: string): ExtensionContext {
		return {
			get ui() {
				check();
				return ui;
			},
			get mode() {
				check();
				return mode;
			},
			get hasUI() {
				return hasUI();
			},
			get cwd() {
				check();
				return cwd;
			},
			get sessionManager() {
				check();
				return sessionManager;
			},
			get modelRegistry() {
				check();
				return runtime.modelRegistryFor(owner);
			},
			get model() {
				return bound().getModel();
			},
			get scopedModels() {
				return bound().getScopedModels();
			},
			get thinkingLevel() {
				check();
				return runtime.getThinkingLevel();
			},
			get signal() {
				return bound().getSignal();
			},
			isIdle: () => bound().isIdle(),
			isProjectTrusted: () => bound().isProjectTrusted(),
			abort: () => bound().abort(),
			hasPendingMessages: () => bound().hasPendingMessages(),
			shutdown: () => bound().shutdown(),
			getContextUsage: () => bound().getContextUsage(),
			compact: (options) => bound().compact(options),
			getSystemPrompt: () => bound().getSystemPrompt(),
		};
	}

	function createCommandContext(): ExtensionCommandContext {
		const notCancelled = () => Promise.resolve({ cancelled: false });
		return Object.assign(createContext(), {
			getSystemPromptOptions: () => bound().getSystemPromptOptions?.() ?? normalizeBuildSystemPromptOptions({ cwd }),
			waitForIdle: () => {
				check();
				return command?.waitForIdle() ?? Promise.resolve();
			},
			newSession: (...args: Parameters<ExtensionCommandContext["newSession"]>) => {
				check();
				return command?.newSession(...args) ?? notCancelled();
			},
			fork: (...args: Parameters<ExtensionCommandContext["fork"]>) => {
				check();
				return command?.fork(...args) ?? notCancelled();
			},
			navigateTree: (...args: Parameters<ExtensionCommandContext["navigateTree"]>) => {
				check();
				return command?.navigateTree(...args) ?? notCancelled();
			},
			switchSession: (...args: Parameters<ExtensionCommandContext["switchSession"]>) => {
				check();
				return command?.switchSession(...args) ?? notCancelled();
			},
			reload: () => {
				check();
				return command?.reload() ?? Promise.resolve();
			},
		});
	}

	return {
		bindCore(context: ExtensionContextActions) {
			actions = context;
		},
		bindCommandContext(context?: ExtensionCommandContextActions) {
			command = context;
		},
		setUIContext(context?: ExtensionUIContext, nextMode: ExtensionMode = "print") {
			modeUI = context;
			mode = nextMode;
		},
		getUIContext() {
			check();
			return ui;
		},
		hasUI,
		createContext,
		createCommandContext,
		createToolContext(id: string, signal: AbortSignal | undefined, owner?: string): ExtensionToolContext {
			return Object.defineProperty(
				Object.assign(createContext(owner), {
					executeTool: (
						name: string,
						args: unknown,
						options: Parameters<ExtensionToolContext["executeTool"]>[2] = {},
					) => {
						const { executeTool } = bound();
						if (executeTool) return executeTool(id, name, args, { ...options, signal: options.signal ?? signal });
						return Promise.resolve({
							toolCall: { type: "toolCall" as const, id: `${id}/0`, name, arguments: {} },
							result: {
								content: [{ type: "text" as const, text: "Nested tool calls are not available in this context" }],
								details: {},
							},
							isError: true,
						});
					},
				}),
				"tools",
				{ enumerable: true, get: () => bound().getCallableTools?.() ?? [] },
			) as ExtensionToolContext;
		},
		createReplacedSessionContext(
			sendMessage: ReplacedSessionContext["sendMessage"],
			sendUserMessage: ReplacedSessionContext["sendUserMessage"],
		): ReplacedSessionContext {
			return Object.assign(createCommandContext(), {
				sendMessage: (...args: Parameters<ReplacedSessionContext["sendMessage"]>) => {
					check();
					return sendMessage(...args);
				},
				sendUserMessage: (...args: Parameters<ReplacedSessionContext["sendUserMessage"]>) => {
					check();
					return sendUserMessage(...args);
				},
			});
		},
	};
}
