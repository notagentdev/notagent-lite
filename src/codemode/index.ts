import type { CodemodeMode } from "../config/index.ts";
import type { ExtensionContext, ExtensionFactory } from "../extensions/index.ts";
import { applyCodemodeStoreWrites, readCodemodeStore } from "./store.ts";
import { CODEMODE_STORE_ENTRY_TYPE, CODEMODE_TOOL_NAME, createCodemodeToolDefinition } from "./tool.ts";

export interface CodemodeExtensionOptions {
	mode?: CodemodeMode;
	inlineBudget?: number;
	models?: boolean;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		let store = new Map<string, unknown>();
		const restoreStore = (ctx: ExtensionContext) => {
			store = readCodemodeStore(ctx.sessionManager.getBranch());
		};
		const register = (mode?: CodemodeMode, inlineBudget?: number) =>
			pi.registerTool({
				...createCodemodeToolDefinition({
					readStore: () => Object.fromEntries(store),
					writeStore: (changes) => {
						pi.appendEntry(CODEMODE_STORE_ENTRY_TYPE, changes);
						applyCodemodeStoreWrites(store, changes);
					},
					models: options.models ?? true,
					getAllTools: pi.getAllTools,
					getMode: () => options.mode ?? mode,
					getInlineBudget: () => options.inlineBudget ?? inlineBudget,
				}),
				defaultActive: false,
			});
		register();
		pi.on("session_start", (event, ctx) => {
			restoreStore(ctx);
			const settings = pi.getSettings().codemode;
			register(settings?.mode, settings?.inlineBudget);
		});

		pi.on("session_tree", (event, ctx) => restoreStore(ctx));

		pi.on("context_with_system", ({ messages }) => {
			let changed = false;
			const projected = messages.map((message) => {
				if (message.role !== "assistant") return message;
				let repaired = false;
				const content = message.content.map((block) => {
					if (block.type !== "toolCall" || block.name !== CODEMODE_TOOL_NAME) return block;
					const args = block.arguments;
					if (typeof args?.code === "string" && Object.keys(args).length === 1) return block;
					repaired = true;
					// Keep the call/result identity and the journaled validation error. Bedrock
					// rejects malformed historical input before the model can see that error.
					return { ...block, arguments: { code: typeof args?.code === "string" ? args.code : "" } };
				});
				if (!repaired) return message;
				changed = true;
				return { ...message, content };
			});
			return changed ? { messages: projected } : undefined;
		});
	};
}

export default createCodemodeExtension();
export { CODEMODE_TOOL_NAME, type CodemodeNestedCall } from "./tool.ts";
export { createToolSearchExtension } from "./tool-search/index.ts";
export { TOOL_SEARCH_TOOL_NAME } from "./tool-search/tool.ts";
