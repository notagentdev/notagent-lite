import { formatBytes, formatDuration, formatLiveDuration, formatPreciseDuration } from "../../text/format.ts";
import { appendRows, truncateLine } from "../../text/layout.ts";
import { highlightCode } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { expandHint, formatTimeout, resultText, stringArg, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

const COLLAPSED_LINES = 5;

/**
 * `● Bash ($ command) [E / T]` with the output in `toolOutput`: the last five visual lines when collapsed, all
 * when expanded, then the truncation warning and the timing row. `powershell` looks the same.
 */
export function renderBashTool(item: ToolItem, state: EntryState, ctx: RenderContext): string[] {
	const callText = commandCallText(item, ctx);
	const result = item.result;
	return toolBlock(item, state, ctx, {
		call: (width) => wrapRows(callText, width),
		suffix: runningSuffix(item, ctx),
		result: result === undefined ? undefined : (width) => outputRows(item, ctx, width),
	});
}

function commandCallText(item: ToolItem, ctx: RenderContext): string {
	const { theme } = ctx;
	const command = stringArg(item.args, "command");
	if (command === null) return theme.fg("error", "[invalid arg]");
	const text = command ?? "";
	if (text.trim() === "") return theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold("$ ")) + highlightCode(theme, text, "bash").join("\n");
}

/** `[E / T]` in `muted` while a started command runs; `[E]` when there is no timeout. */
function runningSuffix(item: ToolItem, ctx: RenderContext): string | undefined {
	if (item.status !== "running" || item.startedAt === undefined) return undefined;
	const elapsed = formatDuration(ctx.frame.now - item.startedAt);
	const timeout = timeoutSeconds(item, ctx);
	return ctx.theme.fg("muted", timeout === undefined ? `[${elapsed}]` : `[${elapsed} / ${formatTimeout(timeout)}]`);
}

function timeoutSeconds(item: ToolItem, ctx: RenderContext): number | undefined {
	const value = item.args.timeout;
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	return ctx.env.defaultBashTimeoutSeconds;
}

function outputRows(item: ToolItem, ctx: RenderContext, width: number): string[] {
	const { theme } = ctx;
	const text = resultText(item.result).trim();
	const fallbackWarning = truncationWarning(item);
	// The shell tool also includes the notice in its model-facing text.
	const embeddedWarning = fallbackWarning
		? /\n\n(\[Showing (?:lines \d+-\d+ of \d+|last [^\n]+ starting at line \d+)[^\n]*?\. (?:Full output: |Could not save the full output)[^\n]*\])$/.exec(
				text,
			)
		: null;
	const output = embeddedWarning ? text.slice(0, embeddedWarning.index) : text;
	const visual =
		output === "" ? [] : output.split("\n").flatMap((line) => wrapRows(theme.fg("toolOutput", line), width));
	const rows: string[] = [];
	if (!ctx.expanded && visual.length > COLLAPSED_LINES) {
		const skipped = visual.length - COLLAPSED_LINES;
		rows.push(truncateLine(expandHint(theme, `... (${skipped} earlier lines,`, ctx.keys.expand), width));
		appendRows(rows, visual.slice(-COLLAPSED_LINES));
	} else {
		appendRows(rows, visual);
	}
	const warning = embeddedWarning?.[1] ?? fallbackWarning;
	if (warning !== undefined) appendRows(rows, wrapRows(theme.fg("warning", warning), width));
	const timing = timingText(item, ctx.frame.now);
	if (timing !== undefined) rows.push(theme.fg("muted", `(${timing})`));
	return rows;
}

/** The truncation fields of a bash result's details that the warning shows. */
interface TruncationInfo {
	readonly truncated: boolean;
	readonly truncatedBy: "lines" | "bytes" | null;
	readonly outputLines: number;
	readonly totalLines: number;
	readonly maxBytes: number;
}

function truncationWarning(item: ToolItem): string | undefined {
	const details = item.result?.details;
	if (typeof details !== "object" || details === null) return undefined;
	const truncation = "truncation" in details ? details.truncation : undefined;
	if (!isTruncationInfo(truncation) || !truncation.truncated) return undefined;
	const parts: string[] = [];
	const fullOutputPath = "fullOutputPath" in details ? details.fullOutputPath : undefined;
	if (typeof fullOutputPath === "string") parts.push(`Full output: ${fullOutputPath}`);
	parts.push(
		truncation.truncatedBy === "lines"
			? `Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`
			: `Truncated: ${truncation.outputLines} lines shown (${formatBytes(truncation.maxBytes)} limit)`,
	);
	return `[${parts.join(". ")}]`;
}

// Details reach the view untyped (`ToolResultData.details` is shared by every tool), so the shape is checked here.
function isTruncationInfo(value: unknown): value is TruncationInfo {
	if (typeof value !== "object" || value === null) return false;
	const record: Record<string, unknown> = { ...value };
	return (
		typeof record.truncated === "boolean" &&
		(record.truncatedBy === "lines" || record.truncatedBy === "bytes" || record.truncatedBy === null) &&
		typeof record.outputLines === "number" &&
		typeof record.totalLines === "number" &&
		typeof record.maxBytes === "number"
	);
}

/** `(3s)` while partial (from one second on), `(850ms)` / `(4s)` once final. */
function timingText(item: ToolItem, now: number): string | undefined {
	if (item.partial) return item.startedAt === undefined ? undefined : formatLiveDuration(now - item.startedAt);
	return item.durationMs === undefined ? undefined : formatPreciseDuration(item.durationMs);
}
