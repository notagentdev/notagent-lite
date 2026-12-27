import type { CodemodeNestedCall } from "../../../codemode/index.ts";
import type { Theme } from "../../../config/index.ts";
import { formatLiveDuration, formatPreciseDuration } from "../../text/format.ts";
import { appendRows, type FittedRow, truncateLine } from "../../text/layout.ts";
import { oneLine } from "../../text/sanitize.ts";
import { highlightCode } from "../../theme/highlight.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { fileChangeRows } from "./file-changes.ts";
import { expandHint, resultText, stringArg, trimOutput, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n(?:\n|$)/;
const status = {
	running: ["warning", "…"],
	ok: ["success", "✓"],
	error: ["error", "✗"],
	cancelled: ["muted", "⊘"],
} as const;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCall(value: unknown): value is CodemodeNestedCall {
	return (
		record(value) &&
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		typeof value.args === "string" &&
		(value.status === "running" || value.status === "ok" || value.status === "error" || value.status === "cancelled") &&
		(value.durationMs === undefined || typeof value.durationMs === "number") &&
		(value.cost === undefined || typeof value.cost === "number") &&
		(value.error === undefined || typeof value.error === "string")
	);
}

function preview(rows: string[], limit: number, ctx: RenderContext, width: number): string[] {
	if (ctx.expanded || rows.length <= limit) return rows;
	const hint = expandHint(ctx.theme, `... (${rows.length - limit} more lines,`, ctx.keys.expand);
	return [...rows.slice(0, limit), truncateLine(hint, width)];
}

function formatCost(value: number): string {
	return `$${value >= 0.01 ? value.toFixed(2) : value.toPrecision(2)}`;
}

function indented(rows: readonly string[]): string[] {
	return rows.map((row) => `  ${row}`);
}

function callRows(call: CodemodeNestedCall, ctx: RenderContext, width: number): string[] {
	const { theme } = ctx;
	const [color, icon] = status[call.status];
	const args = ctx.expanded || call.args.length <= 80 ? call.args : `${call.args.slice(0, 77)}...`;
	const duration = call.durationMs === undefined ? undefined : formatPreciseDuration(call.durationMs);
	const row = [
		theme.fg(color, icon),
		theme.fg("toolTitle", oneLine(call.name)),
		args && theme.fg("muted", oneLine(args)),
		duration && theme.fg("dim", duration),
		call.cost !== undefined && theme.fg("dim", formatCost(call.cost)),
	]
		.filter(Boolean)
		.join(" ");
	const rows = wrapRows(row, width);
	appendRows(rows, indented(fileChangeRows(call, ctx, Math.max(1, width - 2))));
	if (ctx.expanded && call.error) rows.push(...wrapRows(theme.fg("error", call.error), width));
	return rows;
}

function resultRows(item: ToolItem, ctx: RenderContext, width: number): string[] {
	const { theme } = ctx;
	const details = item.result?.details;
	const calls = record(details) && Array.isArray(details.calls) ? details.calls.filter(isCall) : [];
	const count = ctx.expanded ? calls.length : Math.min(calls.length, 8);
	const total = record(details) && typeof details.callCount === "number" ? details.callCount : calls.length;
	const rows =
		total > count
			? [truncateLine(expandHint(theme, `... (${total - count} earlier calls,`, ctx.keys.expand), width)]
			: [];
	for (const call of calls.slice(calls.length - count)) appendRows(rows, callRows(call, ctx, width));
	const priced = calls.flatMap((call) => (call.cost === undefined ? [] : [call.cost]));
	if (priced.length > 1) {
		rows.push(
			...wrapRows(theme.fg("muted", `Model calls: ${formatCost(priced.reduce((sum, cost) => sum + cost, 0))}`), width),
		);
	}
	if (!item.partial) {
		const output = trimOutput(resultText(item.result).replace(SCRIPT_HEADER, ""));
		if (output) {
			const color = item.status === "error" ? "error" : "toolOutput";
			appendRows(
				rows,
				preview(
					output.split("\n").flatMap((line) => wrapRows(theme.fg(color, line), width)),
					5,
					ctx,
					width,
				),
			);
		}
		if (!ctx.expanded && record(details) && typeof details.fullOutputPath === "string") {
			rows.push(...wrapRows(theme.fg("muted", `Full output: ${oneLine(details.fullOutputPath)}`), width));
		}
	}
	const timing =
		item.status === "running"
			? item.startedAt === undefined
				? undefined
				: formatLiveDuration(ctx.frame.now - item.startedAt)
			: item.durationMs === undefined
				? undefined
				: formatPreciseDuration(item.durationMs);
	if (timing) {
		rows.push(...wrapRows(theme.fg("muted", `${item.status === "running" ? "Elapsed" : "Took"} ${timing}`), width));
	}
	return rows;
}

class ScriptRows {
	readonly code: string;
	readonly theme: Theme;
	private readonly highlighted: string[];
	private width?: number;
	private wrapped: string[] = [];

	constructor(code: string, theme: Theme) {
		this.code = code;
		this.theme = theme;
		this.highlighted = highlightCode(theme, code.trimEnd(), "javascript");
	}

	atWidth(width: number): string[] {
		if (width !== this.width) {
			this.width = width;
			this.wrapped = this.highlighted.flatMap((line) => wrapRows(line, width));
		}
		return this.wrapped;
	}
}

function highlightScript(code: string, theme: Theme, width: number, state: EntryState): string[] {
	const cached = state.extension.state.codemodeScript;
	if (cached instanceof ScriptRows && cached.code === code && cached.theme === theme) return cached.atWidth(width);
	const script = new ScriptRows(code, theme);
	state.extension.state.codemodeScript = script;
	return script.atWidth(width);
}

export function renderCodemodeTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const code = stringArg(item.args, "code");
	return toolBlock(item, state, ctx, {
		call: (width) => {
			if (code == null) return [ctx.theme.fg("error", "[invalid arg]")];
			if (!code.trim()) return [ctx.theme.fg("muted", "...")];
			return preview(highlightScript(code, ctx.theme, width, state), 10, ctx, width);
		},
		result: (width) => resultRows(item, ctx, width),
	});
}
