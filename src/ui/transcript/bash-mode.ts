import { dotHeading } from "../primitives/dot.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeText } from "../text/sanitize.ts";
import type { RenderContext } from "./context.ts";
import type { BashModeItem } from "./items.ts";

const COLLAPSED_LINES = 20;

/**
 * A `!` / `!!` command from the editor: `● Bash`, the command, a blank row and the output (the last 20 lines
 * when collapsed), then after completion a blank row and the status lines (hint, cancellation, exit code,
 * truncation). All content rows start in column 2.
 */
export function renderBashMode(item: BashModeItem, ctx: RenderContext): string[] {
	const { theme, width } = ctx;
	const label = item.excludeFromContext ? "Bash (excluded from context)" : "Bash";
	let title = dotHeading(theme, label, item.status, ctx.frame.blinkOn);
	if (item.status === "running") title += theme.fg("muted", ` (${ctx.keys.selectCancel} to cancel)`);
	const command = theme.fg(item.excludeFromContext ? "dim" : "bashMode", `$ ${sanitizeText(item.command)}`);
	const lines = outputLines(item.output);
	const hidden = Math.max(0, lines.length - COLLAPSED_LINES);
	const shown = ctx.expanded ? lines : lines.slice(-COLLAPSED_LINES);
	let outputRows = textRows(`\n${shown.map((line) => theme.fg("muted", line)).join("\n")}`, 2, width);
	if (!ctx.expanded) outputRows = outputRows.slice(-COLLAPSED_LINES);
	return [
		blankRow(width),
		...textRows(title, 0, width),
		...textRows(command, 2, width),
		...outputRows,
		...statusRows(item, ctx, hidden),
	];
}

function outputLines(output: string): string[] {
	const text = sanitizeText(output).replace(/\n+$/, "");
	return text === "" ? [] : text.split("\n");
}

function statusRows(item: BashModeItem, ctx: RenderContext, hidden: number): string[] {
	if (item.status === "running") return [];
	const { theme } = ctx;
	const key = theme.fg("dim", ctx.keys.expand);
	const lines: string[] = [];
	if (hidden > 0) {
		lines.push(
			ctx.expanded
				? theme.fg("muted", "(") + key + theme.fg("muted", " to collapse") + theme.fg("muted", ")")
				: theme.fg("muted", `... ${hidden} more lines (`) +
						key +
						theme.fg("muted", " to expand") +
						theme.fg("muted", ")"),
		);
	}
	if (item.cancelled) lines.push(theme.fg("warning", "(cancelled)"));
	else if (item.exitCode !== undefined && item.exitCode !== 0) lines.push(theme.fg("error", `(exit ${item.exitCode})`));
	if (item.fullOutputPath)
		lines.push(theme.fg("warning", `Output truncated. Full output: ${sanitizeText(item.fullOutputPath)}`));
	return lines.length === 0 ? [] : textRows(`\n${lines.join("\n")}`, 2, ctx.width);
}
