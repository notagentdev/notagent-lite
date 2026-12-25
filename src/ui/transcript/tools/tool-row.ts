import type { FittedRow } from "../../text/layout.ts";
import { oneLine } from "../../text/sanitize.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { renderBashTool } from "./bash-tool.ts";
import { renderCodemodeTool } from "./codemode-tool.ts";
import { renderEditTool } from "./edit-tool.ts";
import { renderGenericTool } from "./generic-tool.ts";
import { resultText, stringArg, wrapRows } from "./parts.ts";
import { renderSkillTool } from "./skill-tool.ts";
import { toolBlock } from "./tool-shell.ts";
import { renderWriteTool } from "./write-tool.ts";

/**
 * A tool row. Built-in tools have their own look; a tool whose definition brings renderers (an extension tool, or
 * an extension overriding a built-in) is drawn by them.
 */
export function renderToolRow(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const renderers = item.renderers;
	if (renderers?.renderCall || renderers?.renderResult || renderers?.renderShell === "self") {
		return renderGenericTool(item, state, ctx);
	}
	if (item.skill) return renderSkillTool(item, state, ctx);
	switch (item.toolName) {
		case "bash":
		case "powershell":
			return renderBashTool(item, state, ctx);
		case "codemode":
			return renderCodemodeTool(item, state, ctx);
		case "write":
			return renderWriteTool(item, state, ctx);
		case "edit":
			return renderEditTool(item, state, ctx);
		case "context_fold":
			return renderContextFoldTool(item, state, ctx);
		default:
			return renderGenericTool(item, state, ctx);
	}
}

/** Shows the fold action and its target, with the result uncoloured at column 2. */
function renderContextFoldTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const text = (...names: string[]) => oneLine(stringArg(item.args, ...names) ?? "").trim();
	const action = text("action");
	const detail =
		action === "fold"
			? foldDetail(text("from"), text("to"))
			: action === "unfold" || action === "restore_to_file"
				? `${action} ${text("fold_id")}`
				: action === "read"
					? `read ${text("entry_id")}`
					: action === "search"
						? `search ${text("query")}`
						: action;
	const output = resultText(item.result).trim();
	return toolBlock(item, state, ctx, {
		call: (width) => wrapRows(detail, width),
		result: output === "" ? undefined : (width) => wrapRows(output, width),
	});
}

function foldDetail(from: string, to: string): string {
	if (from && to) return `fold ${from} .. ${to}`;
	if (from) return `fold from ${from}`;
	if (to) return `fold through ${to}`;
	return "fold default range";
}
