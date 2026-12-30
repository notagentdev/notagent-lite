import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRegistryContract as ModelRegistry, VirtualModelDefinition } from "../models/index.ts";
import type { ElicitationPolicy } from "./elicitation.ts";
import { createEventBus } from "./event-bus.ts";
import { McpServers } from "./mcp-servers.ts";
import type { EventBus, ExtensionActions, ExtensionError, ExtensionRuntime, ProviderConfig } from "./types.ts";

export const NOT_INITIALIZED =
	"Extension runtime not initialized. Action methods cannot be called during extension loading.";

const STALE_CONTEXT =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";

export function notInitialized(): never {
	throw new Error(NOT_INITIALIZED);
}

export interface ProviderActions {
	registerProvider?: (name: string, config: ProviderConfig) => void;
	registerNativeProvider?: (provider: Provider) => void;
	unregisterProvider?: (name: string) => void;
	registerVirtualModel?: (definition: VirtualModelDefinition) => void;
	unregisterVirtualModel?: (provider: string, id: string) => void;
}

export type ProviderRegistration =
	| { kind: "native"; provider: Provider }
	| { kind: "legacy"; name: string; config: ProviderConfig };

type Owned<T> = { owner: string; value: T };
type Publish<T> = (key: string, next?: Owned<T>, previous?: Owned<T>) => void;

export class OwnedRegistrations<T> {
	private byKey = new Map<string, Map<string, T>>();
	private owners = new Map<string, number>();
	private apply?: Publish<T>;

	setOrder(paths: readonly string[]): void {
		this.owners = new Map(paths.map((path, index) => [path, index]));
	}

	bind(apply: Publish<T>, report: (owner: string, error: unknown) => void): void {
		this.apply = apply;
		for (const [key, entries] of this.byKey) {
			const first = this.first(entries);
			if (!first) continue;
			try {
				apply(key, first);
			} catch (error) {
				report(first.owner, error);
			}
		}
	}

	set(key: string, owner: string, value: T): void {
		const entries = this.byKey.get(key) ?? new Map();
		const previous = this.first(entries);
		entries.set(owner, value);
		const first = this.first(entries);
		try {
			if (first?.owner === owner) this.apply?.(key, first, previous);
		} catch (error) {
			const original = previous?.owner === owner ? previous.value : undefined;
			if (original === undefined) entries.delete(owner);
			else entries.set(owner, original);
			throw error;
		}
		this.byKey.set(key, entries);
	}

	delete(key: string, owner: string): void {
		const entries = this.byKey.get(key);
		if (!entries?.has(owner)) return;
		const previous = this.first(entries);
		if (previous?.owner === owner) this.apply?.(key, this.first(entries, owner), previous);
		entries.delete(owner);
		if (entries.size === 0) this.byKey.delete(key);
	}

	get(key: string, owner: string): T | undefined {
		return this.byKey.get(key)?.get(owner);
	}

	get pending(): Owned<T>[] {
		if (this.apply) return [];
		return [...this.byKey.values()].flatMap((entries) => {
			const first = this.first(entries);
			return first ? [first] : [];
		});
	}

	private first(entries: Map<string, T>, exclude?: string) {
		let first: { rank: number; owner: string; value: T } | undefined;
		for (const [owner, value] of entries) {
			if (owner === exclude) continue;
			const rank = this.owners.get(owner) ?? Number.MAX_SAFE_INTEGER;
			if (!first || rank < first.rank) first = { rank, owner, value };
		}
		return first;
	}
}

export interface HostedExtensionRuntime extends ExtensionRuntime {
	isActive(): boolean;
	unregisterVirtualModel(provider: string, id: string, owner?: string): void;
	bus: EventBus;
	mcpServers: McpServers;
	providers: OwnedRegistrations<ProviderRegistration>;
	virtualModels: OwnedRegistrations<VirtualModelDefinition>;
	baselineFlags: Map<string, boolean | string>;
	versions: { commands: number };
	createContext(owner?: string): ReturnType<ExtensionRuntime["createContext"]>;
	modelRegistryFor(owner?: string): ModelRegistry;
	modelPreparers: Map<string, () => Promise<void>>;
	elicitationPolicy?: ElicitationPolicy;
	toolChanged(owner: string, name: string): void;
}

export function createExtensionRuntime(bus: EventBus = createEventBus()): HostedExtensionRuntime {
	let staleMessage: string | undefined;
	const subscriptions = new Set<() => void>();
	const providers = new OwnedRegistrations<ProviderRegistration>();
	const virtualModels = new OwnedRegistrations<VirtualModelDefinition>();
	const actions: ExtensionActions = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		refreshTools: () => undefined,
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
	};
	return {
		...actions,
		bus,
		isActive: () => staleMessage === undefined,
		mcpServers: new McpServers(),
		pendingNamespaces: new Map(),
		providers,
		virtualModels,
		flagValues: new Map(),
		baselineFlags: new Map(),
		versions: { commands: 0 },
		modelRegistryFor: notInitialized,
		modelPreparers: new Map(),
		toolChanged: () => undefined,
		get pendingProviderRegistrations() {
			return providers.pending.flatMap(({ owner: extensionPath, value }) =>
				value.kind === "legacy" ? [{ name: value.name, config: value.config, extensionPath }] : [],
			);
		},
		get pendingNativeProviderRegistrations() {
			return providers.pending.flatMap(({ owner: extensionPath, value }) =>
				value.kind === "native" ? [{ provider: value.provider, extensionPath }] : [],
			);
		},
		get pendingVirtualModelRegistrations() {
			return virtualModels.pending.map(({ owner: extensionPath, value: definition }) => ({
				definition,
				extensionPath,
			}));
		},
		createContext: notInitialized,
		assertActive() {
			if (staleMessage !== undefined) throw new Error(staleMessage);
		},
		invalidate(message = STALE_CONTEXT) {
			if (staleMessage !== undefined) return;
			staleMessage = message;
			for (const unsubscribe of subscriptions) {
				try {
					unsubscribe();
				} catch (error) {
					console.error("Extension subscription cleanup failed", error);
				}
			}
			this.mcpServers.setChangeListener(undefined);
			this.pendingNamespaces.clear();
		},
		trackEventBusSubscription(unsubscribe) {
			const dispose = () => {
				if (subscriptions.delete(dispose)) unsubscribe();
			};
			subscriptions.add(dispose);
			return dispose;
		},
		reportError(error: ExtensionError) {
			if (staleMessage === undefined) console.error(`${error.extensionPath} (${error.event}): ${error.error}`);
		},
		registerProvider(name, config, owner = "") {
			const previous = providers.get(name, owner);
			const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
			const merged = { ...(previous?.kind === "legacy" ? previous.config : undefined), ...defined };
			providers.set(name, owner, { kind: "legacy", name, config: merged });
		},
		registerNativeProvider(provider, owner = "") {
			providers.set(provider.id, owner, { kind: "native", provider });
		},
		unregisterProvider(name, owner = "") {
			providers.delete(name, owner);
		},
		registerVirtualModel(definition, owner = "") {
			virtualModels.set(JSON.stringify([definition.provider, definition.id]), owner, definition);
		},
		unregisterVirtualModel(provider, id, owner = "") {
			virtualModels.delete(JSON.stringify([provider, id]), owner);
		},
	};
}
