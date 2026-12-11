import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { DISCOVERY_GLOBALS, type DiscoveryCatalog, discover } from "@earendil-works/pi-codemode/discovery";
import type { ToolInfo, ToolNamespace } from "../extensions/index.ts";
import { toCodemodeDeclaration } from "./tool.ts";

/**
 * `api()`, `searchTools()`, `describeTool()`, and `describeNamespace()`: lookup and ranked search over the script's
 * nested tools and their namespaces. The catalog is built on the first call, so scripts that look nothing up do not
 * pay for it.
 */
export function createDiscoveryGlobals(
	tools: readonly AgentTool[],
	metadata: ReadonlyMap<string, ToolInfo>,
): CodemodeTool[] {
	let catalog: DiscoveryCatalog | undefined;
	const buildCatalog = (): DiscoveryCatalog => {
		const namespaces = new Map<string, ToolNamespace>();
		const catalogTools = tools.map((tool) => {
			const info = metadata.get(tool.name);
			const namespace = info?.namespace;
			if (namespace && !namespaces.has(namespace.name)) namespaces.set(namespace.name, namespace);
			return { ...toCodemodeDeclaration(tool, info?.promptGuidelines), namespace: namespace?.name };
		});
		return { tools: catalogTools, namespaces: [...namespaces.values()] };
	};
	return DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		execute: (args) => {
			catalog ??= buildCatalog();
			return discover(catalog, name, args as unknown[]);
		},
	}));
}
