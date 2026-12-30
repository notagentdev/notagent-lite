import { addAbortListener } from "node:events";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import {
	DISCOVERY_GLOBALS,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	discover,
	namedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import { comparableName, findToolNamed, pendingNamespaceOf } from "@earendil-works/pi-codemode/names";
import type { ExtensionToolContext, PendingNamespace } from "../extensions/index.ts";
import { type CodemodeToolOptions, getCodemodeCallableTools, toCodemodeDeclaration } from "./tool.ts";

/** Each script sees its starting tools plus arrivals under explicitly declared namespaces. */
export function scriptDiscovery(
	ctx: ExtensionToolContext | undefined,
	tools: readonly AgentTool[],
	options: CodemodeToolOptions,
) {
	const pending = ctx ? (options.getPendingNamespaces?.() ?? []) : [];
	const names = pending.map((entry) => entry.namespace.name);
	const completed = new Map<PendingNamespace, string | undefined>();
	for (const entry of pending) {
		entry.ready.then(
			() => completed.set(entry, undefined),
			(error: unknown) => completed.set(entry, error instanceof Error ? error.message : String(error)),
		);
	}
	const arrived = (namespace: string) =>
		ctx ? getCodemodeCallableTools(ctx.tools).filter((t) => t.name.startsWith(`${namespace}__`)) : [];
	const wait = async (entries: PendingNamespace[], signal: AbortSignal) => {
		signal.throwIfAborted();
		if (!entries.length) return;
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, 60_000);
		const listener = addAbortListener(signal, () => deadline.reject(signal.reason));
		try {
			await Promise.race([Promise.allSettled(entries.map((e) => e.ready)), deadline.promise]);
		} finally {
			clearTimeout(timer);
			listener[Symbol.dispose]();
		}
		signal.throwIfAborted();
	};
	let version = -1;
	let catalog: DiscoveryCatalog;
	function current(): DiscoveryCatalog {
		if (version === completed.size) return catalog;
		const metadata = new Map(options.getAllTools?.().map((t) => [t.name, t]));
		const namespaces = new Map<string, DiscoveryNamespace>();
		const known = new Map(tools.map((t) => [t.name, t]));
		for (const name of names) for (const tool of arrived(name)) known.set(tool.name, tool);
		const declarations = [...known.values()].map((tool) => {
			const info = metadata.get(tool.name);
			const namespace = info?.namespace;
			if (namespace) namespaces.set(namespace.name, namespace);
			return { ...toCodemodeDeclaration(tool, info?.promptGuidelines), namespace: namespace?.name };
		});
		for (const entry of pending)
			if (!completed.has(entry)) namespaces.set(entry.namespace.name, { ...entry.namespace, pending: true });
		catalog = { tools: declarations, namespaces: [...namespaces.values()] };
		version = completed.size;
		return catalog;
	}
	const globals: CodemodeTool[] = DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		async execute(args, { signal }) {
			const wanted = namedNamespaces(current(), name, args as unknown[])
				.filter((n) => n.pending)
				.map((n) => n.name);
			// Existing scripts also use searchTools("server-name") for a specific MCP server.
			// Only wait on an exact server name, never on a general keyword search.
			if (name === "searchTools" && Array.isArray(args) && typeof args[0] === "string" && !args[1]?.namespace) {
				const query = comparableName(args[0]);
				for (const { namespace } of pending)
					if (query && [namespace.name, ...(namespace.aliases ?? [])].some((label) => comparableName(label) === query))
						wanted.push(namespace.name);
			}
			if (wanted.length)
				await wait(
					pending.filter((e) => wanted.includes(e.namespace.name)),
					signal,
				);
			return discover(current(), name, args as unknown[]);
		},
	}));
	return {
		names,
		globals,
		async resolve(name: string, signal: AbortSignal): Promise<AgentTool> {
			const namespace = pendingNamespaceOf(name, names);
			const entry = pending.find((e) => e.namespace.name === namespace);
			if (!entry || !namespace) throw new Error(`Unknown tool "${name}"`);
			await wait([entry], signal);
			const available = arrived(namespace);
			const tool = findToolNamed(available, name);
			if (tool) return tool;
			const error = completed.get(entry);
			const reason = !completed.has(entry)
				? "is still connecting after a minute"
				: error !== undefined
					? `failed to connect: ${error}`
					: available.length
						? "has no such tool. Its tools: " +
							available
								.slice(0, 10)
								.map((t) => t.name)
								.join(", ")
						: "has no tools";
			throw new Error(`Tool "${name}" is not available: ${namespace} ${reason}`);
		},
	};
}
