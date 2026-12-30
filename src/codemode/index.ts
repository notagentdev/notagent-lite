import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import { type CodemodeMode, SettingsManager } from "../config/index.ts";
import type { ExtensionContext, ExtensionFactory } from "../extensions/index.ts";
import { applyCodemodeStoreWrites, readCodemodeStore } from "./store.ts";
import {
	CODEMODE_STORE_ENTRY_TYPE,
	CODEMODE_TOOL_NAME,
	createCodemodeSection,
	createCodemodeToolDefinition,
} from "./tool.ts";

export interface CodemodeExtensionOptions {
	mode?: CodemodeMode;
	inlineBudget?: number;
	models?: boolean;
}

function needsRepair(block: ToolCall): boolean {
	if (block.name !== CODEMODE_TOOL_NAME) return false;
	const args = block.arguments;
	return typeof args?.code !== "string" || Object.keys(args).length !== 1;
}

function malformedCall(message: AgentMessage): boolean {
	return (
		message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && needsRepair(block))
	);
}

function repairCalls(messages: AgentMessage[]): { messages: AgentMessage[] } | undefined {
	let changed = false;
	const projected = messages.map((message) => {
		if (!malformedCall(message) || message.role !== "assistant") return message;
		changed = true;
		// Keep the call/result identity and the journaled validation error. Bedrock
		// rejects malformed historical input before the model can see that error.
		return {
			...message,
			content: message.content.map((block) =>
				block.type === "toolCall" && needsRepair(block)
					? { ...block, arguments: { code: typeof block.arguments?.code === "string" ? block.arguments.code : "" } }
					: block,
			),
		};
	});
	return changed ? { messages: projected } : undefined;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		let store = new Map<string, unknown>();
		let removeRepair: (() => void) | undefined;
		const setRepair = (needed: boolean) => {
			if (needed) removeRepair ??= pi.on("context_with_system", ({ messages }) => repairCalls(messages));
			else if (removeRepair) {
				removeRepair();
				removeRepair = undefined;
			}
		};
		const restoreBranch = (ctx: ExtensionContext) => {
			const branch = ctx.sessionManager.getBranch();
			store = readCodemodeStore(branch);
			setRepair(branch.some((entry) => entry.type === "message" && malformedCall(entry.message)));
		};
		let settings: { mode?: CodemodeMode; inlineBudget?: number } = {};
		const getMode = () => options.mode ?? settings.mode ?? SettingsManager.codemodeDefaults.mode;
		// The direct tools active when the last `codemode` section was written; undefined before the first.
		let listed: ReadonlySet<string> | undefined;
		const register = () =>
			pi.registerTool({
				...createCodemodeToolDefinition({
					readStore: () => Object.fromEntries(store),
					writeStore: (changes) => {
						pi.appendEntry(CODEMODE_STORE_ENTRY_TYPE, changes);
						applyCodemodeStoreWrites(store, changes);
					},
					models: options.models ?? true,
					getAllTools: pi.getAllTools,
					getPendingNamespaces: pi.getPendingNamespaces,
					getMode,
					getListedTools: () => listed,
				}),
				defaultActive: false,
			});
		register();
		pi.on("session_start", (event, ctx) => {
			restoreBranch(ctx);
			settings = pi.getSettings().codemode ?? {};
			register();
		});
		// While codemode is active, every prompt lists the tools and namespaces scripts can call in the
		// `codemode` section, as they are when the prompt starts.
		pi.on("before_agent_start", (event) => {
			const { sections } = event.systemPromptOptions;
			const active = new Set(pi.getActiveTools());
			const tools = pi.getAllTools();
			listed = new Set(
				tools.filter((tool) => tool.exposure === "direct" && active.has(tool.name)).map((tool) => tool.name),
			);
			const budget = options.inlineBudget ?? settings.inlineBudget ?? SettingsManager.codemodeDefaults.inlineBudget;
			const section = active.has(CODEMODE_TOOL_NAME)
				? createCodemodeSection(tools, active, getMode(), budget, pi.getPendingNamespaces())
				: undefined;
			if (section) sections[CODEMODE_TOOL_NAME] = section;
			else delete sections[CODEMODE_TOOL_NAME];
		});

		pi.on("session_tree", (event, ctx) => restoreBranch(ctx));
		pi.on("message_end", ({ message }) => {
			if (malformedCall(message)) setRepair(true);
		});
	};
}

export default createCodemodeExtension();
export { CODEMODE_TOOL_NAME, type CodemodeNestedCall } from "./tool.ts";
export { createToolSearchExtension } from "./tool-search/index.ts";
export { TOOL_SEARCH_TOOL_NAME } from "./tool-search/tool.ts";
