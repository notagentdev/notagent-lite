import { formatBytes, formatDuration, formatLiveDuration, formatPreciseDuration } from "../../text/format.ts";
import { appendRows, type FittedRow, truncateLine } from "../../text/layout.ts";
import { highlightCode } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { fileChangeRows } from "./file-changes.ts";
import { expandHint, formatTimeout, resultText, stringArg, trimOutput, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

const COLLAPSED_LINES = 5;
/** Lines of the command itself when collapsed; a script in a heredoc is shown by its diffs, not by its text. */
const COLLAPSED_COMMAND_LINES = 2;

/**
 * `● Bash ($ command) [E / T]`, the command cut after two lines when collapsed, with the output in `toolOutput`: the last five visual lines when collapsed, all
 * when expanded, then the truncation warning, the files that changed and the timing row. `powershell` looks the same.
 */
export function renderBashTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const callText = commandCallText(item, ctx);
	const result = item.result;
	return toolBlock(item, state, ctx, {
		call: (width) => wrapRows(callText, width),
		suffix: runningSuffix(item, ctx),
		result: result === undefined ? undefined : (width) => outputRows(item, ctx, width),
	});
}

/** `$ command` and its output below a change that ran it through `then_run`. */
export function thenRunRows(item: ToolItem, ctx: RenderContext, width: number): string[] {
	const command = stringArg(item.args, "then_run");
	if (typeof command !== "string" || command.trim() === "" || item.result?.isError) return [];
	const rows = wrapRows(commandCallText({ ...item, args: { command } }, ctx), width);
	const details = item.result?.details;
	const run = typeof details === "object" && details !== null && "thenRun" in details ? details.thenRun : undefined;
	if (!item.result || typeof run !== "object" || run === null || !("details" in run)) return rows;
	const result = { ...item.result, content: item.result.content.slice(1), details: run.details };
	appendRows(rows, outputRows({ ...item, result }, ctx, width));
	return rows;
}

function commandCallText(item: ToolItem, ctx: RenderContext): string {
	const { theme } = ctx;
	const command = stringArg(item.args, "command");
	if (command === null) return theme.fg("error", "[invalid arg]");
	const text = command ?? "";
	if (text.trim() === "") return theme.fg("toolOutput", "...");
	const lines = highlightCode(theme, text, "bash");
	const hidden = !ctx.expanded && lines.length > COLLAPSED_COMMAND_LINES;
	const shown = hidden
		? `${lines.slice(0, COLLAPSED_COMMAND_LINES).join("\n")}${theme.fg("muted", "…")}`
		: lines.join("\n");
	return theme.fg("toolTitle", theme.bold("$ ")) + shown;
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
	const { result } = item;
	const details = result?.details;
	const index =
		typeof details === "object" && details !== null && "truncationNoticeIndex" in details
			? details.truncationNoticeIndex
			: undefined;
	const notice = typeof index === "number" ? result?.content[index] : undefined;
	const resultWithoutNotice =
		result && notice?.type === "text"
			? { ...result, content: result.content.filter((block) => block !== notice) }
			: result;
	const text = resultText(resultWithoutNotice);
	const legacy =
		index === undefined && !item.partial && result?.content.length === 1 ? legacyTruncation(text, details) : undefined;
	const output = trimOutput(legacy?.output ?? text);
	const warning = notice?.type === "text" ? notice.text : (legacy?.notice ?? truncationWarning(item));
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
	if (warning !== undefined) appendRows(rows, wrapRows(theme.fg("warning", warning), width));
	appendRows(rows, fileChangeRows(details, ctx, width));
	const timing = timingText(item, ctx.frame.now);
	if (timing !== undefined) rows.push(theme.fg("muted", `(${timing})`));
	return rows;
}

function legacyTruncation(text: string, details: unknown) {
	if (typeof details !== "object" || details === null || !("truncation" in details)) return;
	const truncation = details.truncation;
	if (!isTruncationInfo(truncation) || !truncation.truncated || typeof truncation.content !== "string") return;

	// The saved tail identifies where the old formatter appended the notice, even if stdout resembles one.
	const tail = truncation.content || "(no output)";
	const prefix = `${tail}\n\n`;
	if (!text.startsWith(prefix)) return;
	const match =
		/^(\[Showing (?:lines \d+-\d+ of \d+|last [^\n]+ starting at line \d+)[^\n]*?\. (?:Full output: |Could not save the full output)[^\n]*\])(?=\n\n|$)/.exec(
			text.slice(prefix.length),
		);
	if (!match) return;
	return { output: tail + text.slice(prefix.length + match[0].length), notice: match[0] };
}

/** The truncation fields of a bash result's details that the warning shows. */
interface TruncationInfo {
	readonly content?: unknown;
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
	const fullOutputError = "fullOutputError" in details ? details.fullOutputError : undefined;
	if (typeof fullOutputError === "string") parts.push(`Could not save the full output: ${fullOutputError}`);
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
