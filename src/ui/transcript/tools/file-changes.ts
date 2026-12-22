import { isAbsolute, relative } from "node:path";
import { type FileChange, type FileChanges, fileChangesOf } from "../../../tools/index.ts";
import { renderDiffRows } from "../../diff/diff.ts";
import { pluralize } from "../../text/format.ts";
import { appendRows } from "../../text/layout.ts";
import { shortenHome } from "../../text/paths.ts";
import { oneLine } from "../../text/sanitize.ts";
import { getLanguageFromPath } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import { expandHint, washedRows, wrapRows } from "./parts.ts";

/** Diff rows per file when collapsed: an edit is shown like the edit tool's, a whole file like the write tool's. */
const COLLAPSED_EDIT_ROWS = 40;
const COLLAPSED_FILE_ROWS = 10;

const VERBS = { created: "Created", deleted: "Deleted", modified: "Updated" } as const;

/**
 * One row per file that changed while a shell command ran, such as `Updated src/a.ts +2 -1`, each followed by its
 * diff. After a git step, which can change many files without editing them, the diffs show only when expanded.
 * `details` are the shell result's; without recorded changes there are no rows.
 */
export function fileChangeRows(details: unknown, ctx: RenderContext, width: number): string[] {
	const changes = fileChangesOf(details);
	if (!changes) return [];
	const { theme } = ctx;
	const rows: string[] = [];
	for (const file of changes.files) {
		appendRows(rows, wrapRows(fileRow(file, ctx), width));
		if (file.diff !== undefined && (ctx.expanded || !changes.gitStep)) appendRows(rows, diffRows(file, ctx, width));
	}
	for (const note of notes(changes)) appendRows(rows, wrapRows(theme.fg("muted", note), width));
	if (!ctx.expanded && changes.gitStep && changes.files.some((file) => file.diff !== undefined)) {
		appendRows(rows, wrapRows(expandHint(theme, "(diffs hidden,", ctx.keys.expand), width));
	}
	return rows;
}

function diffRows({ diff = "", path, status }: FileChange, ctx: RenderContext, width: number): string[] {
	const lines = diff.split("\n");
	const limit = status === "modified" ? COLLAPSED_EDIT_ROWS : COLLAPSED_FILE_ROWS;
	const shown = ctx.expanded ? lines : lines.slice(0, limit);
	const rows = washedRows(renderDiffRows(ctx.theme, shown.join("\n"), getLanguageFromPath(path)), width);
	const hidden = lines.length - shown.length;
	if (hidden > 0) rows.push(...wrapRows(expandHint(ctx.theme, `... (${hidden} more lines,`, ctx.keys.expand), width));
	return rows;
}

function fileRow({ path, status, added, removed }: FileChange, ctx: RenderContext): string {
	const { theme, env } = ctx;
	const inside = relative(env.cwd, path);
	const shown = inside.startsWith("..") || isAbsolute(inside) ? shortenHome(path, env.homeDir) : inside;
	return [
		theme.fg("muted", VERBS[status]),
		theme.fg("toolTitle", theme.bold(oneLine(shown))),
		...(added ? [theme.fg("toolDiffAdded", `+${added}`)] : []),
		...(removed ? [theme.fg("toolDiffRemoved", `-${removed}`)] : []),
		...(added === undefined ? [theme.fg("muted", "(binary)")] : []),
	].join(" ");
}

function notes(changes: FileChanges): string[] {
	return [
		...(changes.moreFiles ? [`... and ${pluralize(changes.moreFiles, "more file", "more files")}`] : []),
		...(changes.gitStep ? ["(a git step in this command can move the working tree, so these may not be edits)"] : []),
		...(changes.shared ? ["(another command ran at the same time, so some changes may be its own)"] : []),
	];
}
