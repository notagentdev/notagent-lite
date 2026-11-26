import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@notagent-lite/tui";

declare const fittedRow: unique symbol;

/** A terminal row after its final layout. */
export type FittedRow = string & { readonly [fittedRow]: true };

export interface RowFitStats {
	/** Rows whose width was measured for final layout. */
	rowMeasurements: number;
}

/** A row of `width` spaces. */
export function blankRow(width: number): FittedRow {
	return " ".repeat(Math.max(0, width)) as FittedRow;
}

/** Cuts a styled line to at most `width` columns, without an ellipsis. */
export function cutLine(line: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
}

/** Cuts a styled line to at most `width` columns and pads it with spaces to exactly `width`. */
export function fitLine(line: string, width: number, stats?: RowFitStats): FittedRow {
	if (width <= 0 || line === "") return blankRow(width);
	if (stats) stats.rowMeasurements++;
	return fitMeasuredLine(line, width, visibleWidth(line));
}

/** Fits a row whose width is already known, optionally adding an ellipsis when it is cut. */
export function fitMeasuredLine(line: string, width: number, columns: number, ellipsis = ""): FittedRow {
	if (width <= 0) return blankRow(width);
	if (columns <= width) return (line + blankRow(width - columns)) as FittedRow;
	// ANSI and tabs can split graphemes in the truncator. Measure the clipped fragment with
	// visibleWidth's normalization before padding it.
	if (/[^\x00-\x7f]/.test(line) && /[\t\x1b]/.test(line)) {
		const cut = truncateToWidth(line, width, ellipsis);
		const clippedWidth = cut === line ? columns : visibleWidth(cut);
		if (clippedWidth <= width) return (cut + blankRow(width - clippedWidth)) as FittedRow;
		// If clipping across the split still overflowed, truncate the normalized text.
		line = stripTerminalSequences(line).replace(/\t/g, "   ");
	}
	return truncateToWidth(line, width, ellipsis, true) as FittedRow;
}

/** Truncates and pads a styled heading, with an ellipsis if it overflows. */
export function fitHeading(line: string, width: number, stats?: RowFitStats): FittedRow {
	if (width <= 0 || line === "") return blankRow(width);
	if (stats) stats.rowMeasurements++;
	return fitMeasuredLine(line, width, visibleWidth(line), "...");
}

/** Fits every line to exactly `width` columns. */
export function fitLines(lines: readonly string[], width: number, stats?: RowFitStats): FittedRow[] {
	return lines.map((line) => fitLine(line, width, stats));
}

/** Truncates a styled line to at most `width` columns, ending it with `...` when something was cut. */
export function truncateLine(line: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "...");
}

/** Word-wraps styled text at `width` columns (tabs become three spaces); always at least one row. */
export function wrapText(text: string, width: number): string[] {
	return wrapTextWithAnsi(text.replace(/\t/g, "   "), Math.max(1, width));
}

/** Prefixes every line with `columns` spaces and fits it to `width`. */
export function indentLines(
	lines: readonly string[],
	columns: number,
	width: number,
	stats?: RowFitStats,
): FittedRow[] {
	const prefix = blankRow(columns);
	return lines.map((line) => fitLine(prefix + line, width, stats));
}

/**
 * The rows of a `Text(text, paddingX, 0)`: wrapped at `width - 2·paddingX`, each row framed by `paddingX`
 * spaces and padded to `width`. Empty or whitespace-only text has no rows. The padding shrinks on very
 * narrow widths so that at least one column of content remains.
 */
export function textRows(
	text: string,
	paddingX: number,
	width: number,
	stats?: RowFitStats,
	lastRows?: number,
): FittedRow[] {
	if (text.trim() === "") return [];
	const padding = Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2)));
	const contentWidth = Math.max(1, width - padding * 2);
	const lines = wrapText(text, contentWidth);
	const visible = lastRows === undefined ? lines : lines.slice(Math.max(0, lines.length - lastRows));
	return indentLines(visible, padding, width, stats);
}

/** Appends rows one by one: spreading an unbounded array into `push` overflows the call stack. */
export function appendRows<Row extends string>(target: Row[], rows: readonly NoInfer<Row>[]): void {
	for (const row of rows) target.push(row);
}
