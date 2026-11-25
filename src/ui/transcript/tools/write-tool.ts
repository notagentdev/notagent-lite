import { diffInfoLine, washedAddedRow } from "../../diff/diff.ts";
import { blankRow } from "../../text/layout.ts";
import { sanitizeText } from "../../text/sanitize.ts";
import { getLanguageFromPath, highlightCode } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { expandHint, pathCallText, resultText, stringArg, washedRows, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

const COLLAPSED_LINES = 10;

/**
 * `● Write (path) +N`, the new content as washed added rows (ten when collapsed), `Added N lines`; an error result
 * follows after a blank row.
 */
export function renderWriteTool(item: ToolItem, state: EntryState, ctx: RenderContext): string[] {
	const { theme } = ctx;
	const path = stringArg(item.args, "path", "file_path");
	const content = stringArg(item.args, "content");
	const lines = typeof content === "string" ? contentLines(content) : [];
	const result = item.result;
	return toolBlock(item, state, ctx, {
		call: (width) => [
			...wrapRows(pathCallText(theme, ctx.env, path), width),
			...previewRows(ctx, lines, typeof path === "string" ? path : "", width),
		],
		suffix: lines.length > 0 ? theme.fg("toolDiffAdded", `+${lines.length}`) : undefined,
		result: result?.isError
			? (width) => [blankRow(width), ...wrapRows(theme.fg("error", resultText(result)), width)]
			: undefined,
	});
}

/** The content's lines without trailing empty lines. */
function contentLines(content: string): string[] {
	const lines = sanitizeText(content).split("\n");
	while (lines.length > 0 && lines.at(-1) === "") lines.pop();
	return lines;
}

function previewRows(ctx: RenderContext, lines: readonly string[], path: string, width: number): string[] {
	const { theme } = ctx;
	if (lines.length === 0) return [];
	const shown = ctx.expanded ? lines : lines.slice(0, COLLAPSED_LINES);
	const language = getLanguageFromPath(path);
	const highlighted =
		language === undefined
			? shown.map((line) => theme.fg("toolOutput", line))
			: highlightCode(theme, shown.join("\n"), language);
	const numberWidth = String(lines.length).length;
	const rows = washedRows(
		highlighted.map((line, index) =>
			washedAddedRow(theme, String(index + 1).padStart(numberWidth), line.replace(/\t/g, "   ")),
		),
		width,
	);
	const hidden = lines.length - shown.length;
	if (hidden > 0) {
		rows.push(
			...wrapRows(expandHint(theme, `... (${hidden} more lines, ${lines.length} total,`, ctx.keys.expand), width),
		);
	}
	const info = diffInfoLine(theme, lines.length, 0);
	if (info !== undefined) rows.push(...wrapRows(info, width));
	return rows;
}
