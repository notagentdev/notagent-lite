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
} from "./discovery.ts";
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

type StagedExtension = { extension: Extension; transaction: ReturnType<typeof createExtensionAPI> };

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
		sourceInfo: entry.sourceInfo,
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

export async function loadExtensions(
	entries: readonly DiscoveredExtension[],
	options: LoadExtensionOptions,
): Promise<HostedLoadResult> {
	const {
		cwd,
		eventBus,
		codingAgentEntry,
		flagValues,
		inlineExtensions = [],
		preTrust = false,
		autoloadBuiltins = true,
		scope = createExtensionLoadScope(),
	} = options;
	const runtime = createExtensionRuntime(eventBus);
	runtime.baselineFlags = new Map(flagValues);
	const errors: HostedLoadResult["errors"] = [];
	const extensions: Extension[] = [];
	const staged: StagedExtension[] = [];
	const visibleMcp = new McpServers();
	let validator: Promise<Pick<ModelRuntime, "validateExtensionRegistrations">> | undefined;
	const validateModels = async (transaction: StagedExtension["transaction"], previous: StagedExtension[]) => {
		if (!transaction.providers.size && !transaction.virtualModels.size) return;
		validator ??= options.modelRuntime
			? Promise.resolve(options.modelRuntime)
			: ModelRuntime.create({ agentDir: options.agentDir });
		const winners = new Map(transaction.providers);
		for (const { transaction: prior } of [...previous].reverse()) {
			for (const [id, provider] of prior.providers) winners.set(id, provider);
		}
		const virtual = [
			...previous.flatMap(({ transaction: prior }) => [...prior.virtualModels.values()]),
			...transaction.virtualModels.values(),
		];
		(await validator).validateExtensionRegistrations(transaction.providers, virtual, winners);
	};
	const currentFlags = new Map<string, ExtensionFlag>();
	const readFlag = (name: string) => currentFlags.get(name);
	const claimFlag = (name: string) => {
		const flag = extensions.find((extension) => extension.flags.has(name))?.flags.get(name);
		const value = runtime.baselineFlags.get(name) ?? (flag && options.resolveFlag?.(name, flag)) ?? flag?.default;
		if (value === undefined) runtime.flagValues.delete(name);
		else runtime.flagValues.set(name, value);
	};

	const inline = inlineExtensions.map((entry, index) => inlineEntry(entry, index, cwd));
	const available = new Map(inline.filter((entry) => entry.builtin).map((entry) => [entry.path, entry]));
	const selected = new Set<string>();
	const requested = entries.flatMap<DiscoveredExtension | ReturnType<typeof inlineEntry>>((entry) => {
		if (preTrust && entry.sourceInfo.scope === "project") return [];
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
			(!preTrust && autoloadBuiltins && available.get(entry.path) === entry && !selected.has(entry.path)),
	);
	for (const entry of [...requested, ...remaining]) {
		const extension = makeExtension(entry);
		const transaction = createExtensionAPI(
			extension,
			runtime,
			cwd,
			visibleMcp,
			readFlag,
			claimFlag,
			options.resolveFlag,
		);
		try {
			let factory: ExtensionFactory;
			if ("factory" in entry) {
				factory = entry.factory;
			} else {
				factory = await scope.importFactory(entry.resolvedPath, codingAgentEntry, cwd);
			}
			await factory(transaction.api);
			if (!extension.replaceable) {
				await validateModels(
					transaction,
					staged.filter(({ extension }) => !extension.replaceable),
				);
				const batch = visibleMcp.fork();
				for (const server of transaction.servers()) batch.register(server, extension.resolvedPath);
				visibleMcp.commit(batch);
				for (const [name, flag] of extension.flags) {
					if (!currentFlags.has(name)) currentFlags.set(name, flag);
				}
			}
			staged.push({ extension, transaction });
		} catch (error) {
			transaction.discard();
			errors.push({ path: entry.path, error: errorMessage(error) });
		}
	}

	const committed: StagedExtension[] = [];
	for (const candidate of staged) {
		const { extension, transaction } = candidate;
		if (
			extension.replaceable &&
			(staged.some((other) => !other.extension.replaceable && conflicts(extension, other.extension)) ||
				committed.some((other) => conflicts(extension, other.extension)))
		) {
			transaction.discard();
			continue;
		}
		try {
			await validateModels(transaction, committed);
			const batch = runtime.mcpServers.fork();
			for (const server of transaction.servers()) batch.register(server, extension.resolvedPath);
			transaction.commit();
			runtime.mcpServers.commit(batch);
			extensions.push(extension);
			committed.push(candidate);
		} catch (error) {
			transaction.discard();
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
	return { extensions, runtime, errors };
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
