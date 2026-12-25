import { diffLines } from "diff";
import type { Theme } from "../../../config/index.ts";
import { renderDiffRows } from "../../diff/diff.ts";
import { type FittedRow, textRows } from "../../text/layout.ts";
import { getLanguageFromPath } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { thenRunRows } from "./bash-tool.ts";
import { pathCallText, resultText, stringArg, washedRows, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

/**
 * `● Edit (path) +A -R` with the whole diff under the heading, never truncated: the result's diff once it
 * arrives, the host's preview before. A preview failure shows its error instead; a result error that differs from
 * it follows in the body at column 3.
 */
export function renderEditTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const { theme } = ctx;
	const path = stringArg(item.args, "path", "file_path");
	const language = typeof path === "string" ? getLanguageFromPath(path) : undefined;
	const preview = item.editPreview;
	const diff = resultDiff(item) ?? (preview?.kind === "diff" ? preview.diff : undefined);
	const previewError = preview?.kind === "error" ? preview.error : undefined;
	const result = item.result;
	const resultError = result?.isError ? resultText(result) : undefined;
	return toolBlock(item, state, ctx, {
		call: (width) => [
			...wrapRows(pathCallText(theme, ctx.env, path), width),
			...(diff !== undefined
				? washedRows(renderDiffRows(theme, diff, language), width)
				: previewError !== undefined
					? wrapRows(theme.fg("error", previewError), width)
					: []),
			...thenRunRows(item, ctx, width),
		],
		suffix: changeCounts(theme, item.args.edits),
		result:
			resultError !== undefined && resultError !== previewError
				? (width) => textRows(theme.fg("error", resultError), 1, width)
				: undefined,
	});
}

/** The display diff from a successful result's details. */
function resultDiff(item: ToolItem): string | undefined {
	const details = item.result?.details;
	if (item.result?.isError || typeof details !== "object" || details === null || !("diff" in details)) return undefined;
	return typeof details.diff === "string" ? details.diff : undefined;
}

/** `+A -R` from a line diff of every edit's old and new text; zero counts are left out. */
function changeCounts(theme: Theme, edits: unknown): string | undefined {
	if (!Array.isArray(edits)) return undefined;
	let added = 0;
	let removed = 0;
	for (const edit of edits) {
		const oldText = typeof edit === "object" && edit !== null && "oldText" in edit ? edit.oldText : undefined;
		const newText = typeof edit === "object" && edit !== null && "newText" in edit ? edit.newText : undefined;
		if (typeof oldText !== "string" || typeof newText !== "string") continue;
		for (const change of diffLines(oldText, newText)) {
			if (change.added) added += change.count;
			if (change.removed) removed += change.count;
		}
	}
	const parts = [
		...(added > 0 ? [theme.fg("toolDiffAdded", `+${added}`)] : []),
		...(removed > 0 ? [theme.fg("toolDiffRemoved", `-${removed}`)] : []),
	];
	return parts.length > 0 ? parts.join(" ") : undefined;
}
