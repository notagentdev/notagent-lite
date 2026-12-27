import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as agentCore from "@earendil-works/pi-agent-core";
import * as models from "@earendil-works/pi-ai/models";
import * as oauth from "@earendil-works/pi-ai/oauth";
import * as providers from "@earendil-works/pi-ai/providers/all";
import * as tui from "@notagent-lite/tui";
import { createJiti } from "jiti";
import * as typebox from "typebox";
import * as compile from "typebox/compile";
import * as value from "typebox/value";
import { ModelRuntime } from "../models/index.ts";
import { createExtensionAPI } from "./api.ts";
import {
	createExtensionDiscovery,
	createExtensionDiscoveryPass,
	type DiscoveredExtension,
	type ExtensionDiscoveryOptions,
	extensionPathKey,
} from "./discovery.ts";
import { createEventBus } from "./event-bus.ts";
import { extensionSource } from "./execution.ts";
import { errorMessage, isRecord } from "./helpers.ts";
import { McpServers } from "./mcp-servers.ts";
import * as ai from "./pi-ai-view.ts";
import { createExtensionRuntime, type HostedExtensionRuntime } from "./runtime.ts";
import type {
	EventBus,
	Extension,
	ExtensionFactory,
	ExtensionFlag,
	InlineExtension,
	LoadExtensionsResult,
} from "./types.ts";

export interface LoadExtensionOptions {
	cwd: string;
	codingAgentEntry: string;
	agentDir?: string;
	eventBus?: EventBus;
	inlineExtensions?: readonly InlineExtension[];
	flagValues?: ReadonlyMap<string, boolean | string>;
	resolveFlag?: (name: string, flag: ExtensionFlag) => boolean | string | undefined;
	/** Run only extensions eligible to help decide project trust. */
	preTrust?: boolean;
	scope?: ReturnType<typeof createExtensionLoadScope>;
	/** Include built-ins without an explicit CLI selection. */
	autoloadBuiltins?: boolean;
	/** Catalog used to validate model registrations before publishing a factory. */
	modelRuntime?: Pick<ModelRuntime, "validateExtensionRegistrations">;
}

export interface HostedLoadResult extends LoadExtensionsResult {
	runtime: HostedExtensionRuntime;
}

type StagedExtension = {
	extension: Extension;
	transaction: ReturnType<typeof createExtensionAPI>;
	retained: boolean;
};

async function createImporter(entryPath: string, cwd: string) {
	const codingAgent: unknown = await import(pathToFileURL(resolve(cwd, entryPath)).href);
	const hostModules = {
		"pi-coding-agent": codingAgent,
		"pi-agent-core": agentCore,
		"pi-tui": tui,
		"pi-ai": ai,
		"pi-ai/compat": ai,
		"pi-ai/models": models,
		"pi-ai/oauth": oauth,
		"pi-ai/providers/all": providers,
	};
	const virtualModules: Record<string, unknown> = { "notagent-lite": codingAgent, "@notagent-lite/tui": tui };
	for (const scope of ["@earendil-works", "@mariozechner"]) {
		for (const [name, module] of Object.entries(hostModules)) virtualModules[`${scope}/${name}`] = module;
	}
	for (const root of ["typebox", "@sinclair/typebox"]) {
		virtualModules[root] = typebox;
		virtualModules[`${root}/compile`] = compile;
		virtualModules[`${root}/value`] = value;
	}

	const jiti = createJiti(fileURLToPath(import.meta.url), {
		virtualModules,
		interopDefault: false,
		fsCache: true,
		moduleCache: false,
		tryNative: false,
	});
	// Jiti's evaluation cache propagates to imports of an entry, while its disk cache stores only compiled code.
	const cache: typeof jiti.cache = Object.create(null);
	return async (path: string): Promise<ExtensionFactory> => {
		try {
			const source = cache[path]?.loaded
				? cache[path]?.exports
				: await jiti.evalModule(await readFile(path, "utf8"), {
						filename: path,
						async: true,
						cache,
						forceTranspile: true,
					});
			const factory = (isRecord(source) ? source.default : undefined) ?? source;
			if (typeof factory !== "function") throw new Error(`Extension does not export a valid factory function: ${path}`);
			return factory as ExtensionFactory;
		} catch (error) {
			for (const [id, module] of Object.entries(cache)) {
				if (!module.loaded) delete cache[id];
			}
			delete cache[path];
			throw error;
		}
	};
}

/** Shares asynchronous discovery and module imports across the two passes of one generation. */
export function createExtensionLoadScope() {
	const filesystem = createExtensionDiscoveryPass();
	const factories = new Map<string, Promise<ExtensionFactory>>();
	let importer: Promise<Awaited<ReturnType<typeof createImporter>>> | undefined;
	return {
		discover: (options: ExtensionDiscoveryOptions) => createExtensionDiscovery(options, filesystem),
		importFactory(path: string, entry: string, cwd: string) {
			const cached = factories.get(path);
			if (cached) return cached;
			importer ??= createImporter(entry, cwd);
			const factory = importer.then((load) => load(path));
			factories.set(path, factory);
			return factory;
		},
	};
}

function inlineEntry(inline: InlineExtension, index: number, cwd: string) {
	const options = typeof inline === "function" ? { name: String(index + 1), factory: inline } : inline;
	const path = options.builtin ? `builtin:${options.name}` : `<inline:${options.name}>`;
	return {
		builtin: options.builtin,
		path,
		resolvedPath: `${path}#${index}`,
		hidden: options.hidden ?? options.builtin,
		replaceable: options.replaceable,
		factory: options.factory,
		sourceInfo: { path, source: path, scope: "temporary" as const, origin: "top-level" as const, baseDir: cwd },
	};
}

function makeExtension(entry: DiscoveredExtension & Pick<Extension, "hidden" | "replaceable">): Extension {
	return {
		path: entry.path,
		resolvedPath: entry.resolvedPath,
		sourceInfo: { ...entry.sourceInfo },
		hidden: entry.hidden,
		replaceable: entry.replaceable,
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function conflicts(left: Extension, right: Extension): boolean {
	return (["tools", "commands", "flags"] as const).some((key) =>
		[...left[key].keys()].some((name) => right[key].has(name)),
	);
}

function isReplaced(candidate: StagedExtension, staged: StagedExtension[], accepted: StagedExtension[]): boolean {
	const { extension } = candidate;
	return (
		extension.replaceable === true &&
		(staged.some((other) => !other.extension.replaceable && conflicts(extension, other.extension)) ||
			accepted.some((other) => conflicts(extension, other.extension)))
	);
}

function selectEntries(
	entries: readonly DiscoveredExtension[],
	{ cwd, inlineExtensions = [], autoloadBuiltins = true }: LoadExtensionOptions,
	preTrust: boolean,
	errors: HostedLoadResult["errors"],
) {
	const inline = inlineExtensions.map((entry, index) => inlineEntry(entry, index, cwd));
	const available = new Map(inline.filter((entry) => entry.builtin).map((entry) => [entry.path, entry]));
	const excluded = new Set(entries.filter(({ path }) => path.startsWith("-builtin:")).map(({ path }) => path.slice(1)));
	const selected = new Set<string>();
	const requested = entries.flatMap<DiscoveredExtension | ReturnType<typeof inlineEntry>>((entry) => {
		if (preTrust && entry.sourceInfo.scope === "project") return [];
		if (entry.path.startsWith("-builtin:") || excluded.has(entry.path)) return [];
		if (!entry.resolvedPath.startsWith("builtin:")) return [entry];
		if (preTrust || selected.has(entry.path)) return [];
		const builtin = available.get(entry.path);
		if (!builtin) {
			errors.push({ path: entry.path, error: `Unknown built-in extension "${entry.path}"` });
			return [];
		}
		selected.add(entry.path);
		return [builtin];
	});
	const remaining = inline.filter(
		(entry) =>
			!entry.builtin ||
			(!preTrust &&
				autoloadBuiltins &&
				!excluded.has(entry.path) &&
				available.get(entry.path) === entry &&
				!selected.has(entry.path)),
	);
	return [...requested, ...remaining];
}

function modelValidation(agentDir: string | undefined, supplied?: LoadExtensionOptions["modelRuntime"]) {
	let temporary: ModelRuntime | undefined;
	return {
		async validate(transaction: StagedExtension["transaction"], previous: StagedExtension[]) {
			if (!transaction.providers.size && !transaction.virtualModels.size) return;
			let catalog = supplied;
			if (!catalog) {
				temporary ??= await ModelRuntime.create({ agentDir });
				catalog = temporary;
			}
			const winners = new Map(transaction.providers);
			for (const { transaction: prior } of [...previous].reverse()) {
				for (const [id, provider] of prior.providers) winners.set(id, provider);
			}
			const virtual = [
				...previous.flatMap(({ transaction: prior }) => [...prior.virtualModels.values()]),
				...transaction.virtualModels.values(),
			];
			catalog.validateExtensionRegistrations(transaction.providers, virtual, winners);
		},
		close: () => temporary?.close(),
	};
}

function stageServers(registry: McpServers, { extension, transaction, retained }: StagedExtension) {
	const batch = registry.fork();
	for (const server of transaction.servers()) {
		// A retained factory registered against the pre-trust order. Keep the final owner's server.
		if (!retained || !batch.get(server.name)) batch.register(server, extension.resolvedPath);
	}
	return batch;
}

function createExtensionLoader(options: LoadExtensionOptions) {
	const { cwd, eventBus, codingAgentEntry, flagValues, scope = createExtensionLoadScope() } = options;
	const runtime = createExtensionRuntime(eventBus);
	runtime.baselineFlags = new Map(flagValues);
	const errors: HostedLoadResult["errors"] = [];
	const extensions: Extension[] = [];
	const preloaded = new Map<string, StagedExtension | undefined>();
	let finalized = false;
	const currentFlags = new Map<string, ExtensionFlag>();
	const readFlag = (name: string) => currentFlags.get(name);
	const claimFlag = (name: string) => {
		const flag = extensions.find((extension) => extension.flags.has(name))?.flags.get(name);
		const value = runtime.baselineFlags.get(name) ?? (flag && options.resolveFlag?.(name, flag)) ?? flag?.default;
		if (value === undefined) runtime.flagValues.delete(name);
		else runtime.flagValues.set(name, value);
	};

	function discardPreloaded() {
		for (const candidate of preloaded.values()) candidate?.transaction.discard();
		preloaded.clear();
	}

	async function stageEntries(
		entries: readonly DiscoveredExtension[],
		preTrust: boolean,
		validate?: ReturnType<typeof modelValidation>["validate"],
		inlineExtensions = options.inlineExtensions,
	) {
		const staged: StagedExtension[] = [];
		const visibleMcp = new McpServers();
		currentFlags.clear();
		try {
			for (const entry of selectEntries(
				entries,
				{ ...options, inlineExtensions },
				preTrust || options.preTrust === true,
				errors,
			)) {
				runtime.assertActive();
				const key = extensionPathKey(entry.resolvedPath);
				const loaded = preloaded.get(key);
				if (!loaded && preloaded.has(key)) continue;
				const extension = loaded?.extension ?? makeExtension(entry);
				const transaction =
					loaded?.transaction ??
					createExtensionAPI(extension, runtime, cwd, visibleMcp, readFlag, claimFlag, options.resolveFlag);
				const candidate = { extension, transaction, retained: loaded !== undefined };
				try {
					if (loaded) {
						// A trusted alias can change which declaration supplies the metadata for this file.
						Object.assign(extension.sourceInfo, entry.sourceInfo);
						extension.path = entry.path;
					} else {
						const factory =
							"factory" in entry ? entry.factory : await scope.importFactory(entry.resolvedPath, codingAgentEntry, cwd);
						runtime.assertActive();
						await extensionSource.run(extension.path, () => factory(transaction.api));
					}
					runtime.assertActive();
					if (!extension.replaceable) {
						if (validate) {
							await validate(
								transaction,
								staged.filter(({ extension }) => !extension.replaceable),
							);
						}
						runtime.assertActive();
						visibleMcp.commit(stageServers(visibleMcp, candidate));
						for (const [name, flag] of extension.flags) {
							if (!currentFlags.has(name)) currentFlags.set(name, flag);
						}
					}
					staged.push(candidate);
					if (preTrust) preloaded.set(key, candidate);
					else preloaded.delete(key);
				} catch (error) {
					transaction.discard();
					runtime.assertActive();
					errors.push({ path: entry.path, error: errorMessage(error) });
					if (preTrust) preloaded.set(key, undefined);
					else preloaded.delete(key);
				}
			}
			return staged;
		} catch (error) {
			for (const { transaction } of staged) transaction.discard();
			throw error;
		}
	}

	async function commitExtensions(staged: StagedExtension[], validate: ReturnType<typeof modelValidation>["validate"]) {
		const committed: StagedExtension[] = [];
		for (const candidate of staged) {
			runtime.assertActive();
			const { extension, transaction } = candidate;
			if (isReplaced(candidate, staged, committed)) {
				transaction.discard();
				continue;
			}
			try {
				await validate(transaction, committed);
				runtime.assertActive();
				const batch = stageServers(runtime.mcpServers, candidate);
				transaction.commit();
				runtime.mcpServers.commit(batch);
				extensions.push(extension);
				committed.push(candidate);
			} catch (error) {
				transaction.discard();
				runtime.assertActive();
				errors.push({ path: extension.path, error: errorMessage(error) });
			}
		}
		const order = extensions.map((extension) => extension.resolvedPath);
		runtime.providers.setOrder(order);
		runtime.virtualModels.setOrder(order);
		for (const extension of extensions) {
			for (const name of extension.flags.keys()) claimFlag(name);
		}
		for (const { transaction } of committed) transaction.emitPending();
	}

	function invalidate() {
		runtime.invalidate();
		discardPreloaded();
	}

	return {
		runtime,
		invalidate,
		async preload(entries: readonly DiscoveredExtension[]) {
			// The invocation's catalogue is created after trust resolves.
			const staged = await stageEntries(entries, true);
			const selected: StagedExtension[] = [];
			for (const candidate of staged) {
				if (!isReplaced(candidate, staged, selected)) selected.push(candidate);
			}
			return {
				extensions: selected.map(({ extension }) => extension),
				openTrustBus() {
					const bus = createEventBus();
					const close = selected.map(({ transaction }) => transaction.shareTrustBus(bus));
					return () => {
						for (const stopSharing of close) stopSharing();
					};
				},
			};
		},
		async load(
			entries: readonly DiscoveredExtension[],
			modelRuntime?: LoadExtensionOptions["modelRuntime"],
			inlineExtensions?: LoadExtensionOptions["inlineExtensions"],
		) {
			if (finalized) throw new Error("This extension generation has already been loaded.");
			finalized = true;
			const models = modelValidation(options.agentDir, modelRuntime);
			let staged: StagedExtension[] = [];
			try {
				try {
					staged = await stageEntries(entries, false, models.validate, inlineExtensions);
					discardPreloaded();
					await commitExtensions(staged, models.validate);
				} finally {
					await models.close();
				}
				return { extensions, runtime, errors };
			} catch (error) {
				invalidate();
				for (const { transaction } of staged) transaction.discard();
				throw error;
			}
		},
	};
}

export async function loadExtensions(
	entries: readonly DiscoveredExtension[],
	options: LoadExtensionOptions,
): Promise<HostedLoadResult> {
	const loader = createExtensionLoader(options);
	return loader.load(entries, options.modelRuntime);
}

export async function preloadProjectTrustExtensions(
	entries: readonly DiscoveredExtension[],
	options: LoadExtensionOptions,
	signal: AbortSignal,
) {
	const loader = createExtensionLoader(options);
	signal.addEventListener("abort", loader.invalidate, { once: true });
	try {
		signal.throwIfAborted();
		const trust = await loader.preload(entries);
		signal.throwIfAborted();
		return { ...trust, runtime: loader.runtime, invalidate: loader.invalidate, load: loader.load };
	} catch (error) {
		loader.invalidate();
		signal.throwIfAborted();
		throw error;
	} finally {
		signal.removeEventListener("abort", loader.invalidate);
	}
}

export async function discoverAndLoadExtensions(
	options: ExtensionDiscoveryOptions &
		LoadExtensionOptions & {
			trusted: boolean;
			discovery?: ReturnType<typeof createExtensionDiscovery>;
		},
): Promise<HostedLoadResult> {
	const scope = options.scope ?? createExtensionLoadScope();
	const { entries, errors } = await (options.discovery ?? scope.discover(options)).discover(
		options.trusted && !options.preTrust,
	);
	const loaded = await loadExtensions(entries, {
		...options,
		scope,
		autoloadBuiltins: options.autoloadBuiltins ?? !options.noExtensions,
	});
	return { ...loaded, errors: [...errors, ...loaded.errors] };
}
