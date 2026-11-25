import type { ExtensionFactory } from "../../extensions/index.ts";
import type { SessionEntry } from "../../session/index.ts";
import { createToolSearchToolDefinition, TOOL_SEARCH_TOOL_NAME } from "./tool.ts";

const LOAD_ENTRY = "tool-search-load";

function searchLoads(branch: readonly SessionEntry[]): Set<string> {
	const loaded = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== LOAD_ENTRY || !Array.isArray(entry.data)) continue;
		for (const name of entry.data) if (typeof name === "string") loaded.add(name);
	}
	return loaded;
}

export function createToolSearchExtension(): ExtensionFactory {
	return (pi) => {
		let current = new Set<string>();
		pi.registerTool({
			...createToolSearchToolDefinition({
				tools: pi,
				onLoad: (names) => {
					for (const name of names) current.add(name);
					pi.appendEntry(LOAD_ENTRY, names);
				},
			}),
			defaultActive: false,
		});
		const restore = (branch: readonly SessionEntry[]) => {
			const active = pi.getActiveTools();
			const next = active.includes(TOOL_SEARCH_TOOL_NAME) ? searchLoads(branch) : new Set<string>();
			if (current.size || next.size) {
				pi.setActiveTools([...active.filter((name) => !current.has(name) || next.has(name)), ...next]);
			}
			current = next;
		};
		pi.on("session_start", (...[, ctx]) => restore(ctx.sessionManager.getBranch()));
		pi.on("session_tree", (...[, ctx]) => restore(ctx.sessionManager.getBranch()));
	};
}

export default createToolSearchExtension();
