import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import type { ToolInfo, ToolNamespace } from "../extensions/index.ts";
import { truncateText } from "./output.ts";
import { Bm25Ranker, createToolSearchDocument, DEFAULT_TOOL_SEARCH_LIMIT } from "./tool-search/tool.ts";

/**
 * Whether `query` names the namespace: its name or one of its aliases, as written or as the same
 * script identifier (`dev-radius` and `dev_radius` are both `dev_radius`).
 */
function isNamespaceName(namespace: ToolNamespace, query: string): boolean {
	const queryId = toCodemodeIdentifier(query);
	return [namespace.name, ...(namespace.aliases ?? [])].some(
		(name) => name === query || toCodemodeIdentifier(name) === queryId,
	);
}

/**
 * `searchTools()`, `describeTool()`, and `describeNamespace()`: ranked search and lookup over the
 * script's nested tools and their namespaces.
 */
export function createDiscoveryGlobals(
	tools: readonly AgentTool[],
	samples: ReadonlyMap<string, string>,
	metadata: ReadonlyMap<string, ToolInfo>,
): CodemodeTool[] {
	const ranker = new Bm25Ranker();
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const entry = (name: string) => ({
		name: toCodemodeIdentifier(name),
		description: truncateText(byName.get(name)?.description.trim().split(/\r?\n/, 1)[0] ?? "", 500),
	});
	return [
		{
			name: "searchTools",
			spread: true,
			execute: (args) => {
				const [query, searchOptions] = args as [unknown, { limit?: unknown; namespace?: unknown } | undefined];
				if (typeof query !== "string") throw new Error("searchTools() expects a query string");
				const limit = searchOptions?.limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
				if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
					throw new Error("searchTools() limit must be a positive integer");
				}
				const namespace = searchOptions?.namespace;
				if (namespace !== undefined && namespace !== null && typeof namespace !== "string") {
					throw new Error("searchTools() namespace must be a string");
				}
				const documents = tools.flatMap((tool) => {
					const toolNamespace = metadata.get(tool.name)?.namespace;
					if (namespace && (!toolNamespace || !isNamespaceName(toolNamespace, namespace))) return [];
					return [createToolSearchDocument(tool, toolNamespace)];
				});
				return ranker.rank(query, documents, limit).map((match) => entry(match.name));
			},
		},
		{
			name: "describeTool",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
				const tool = tools.find(
					(candidate) => candidate.name === name || toCodemodeIdentifier(candidate.name) === name,
				);
				return tool ? samples.get(tool.name) : undefined;
			},
		},
		{
			name: "describeNamespace",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				if (typeof name !== "string") throw new Error("describeNamespace() expects a namespace name");
				let namespace: ToolNamespace | undefined;
				const names: string[] = [];
				for (const tool of tools) {
					const toolNamespace = metadata.get(tool.name)?.namespace;
					if (!toolNamespace || !isNamespaceName(toolNamespace, name)) continue;
					namespace ??= toolNamespace;
					names.push(toCodemodeIdentifier(tool.name));
				}
				if (!namespace) return undefined;
				return {
					name: namespace.name,
					...(namespace.description ? { description: namespace.description } : {}),
					...(namespace.instructions ? { instructions: namespace.instructions } : {}),
					tools: names,
				};
			},
		},
	];
}
