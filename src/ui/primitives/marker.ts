import { stripTerminalSequences, visibleWidth } from "@notagent-lite/tui";
import { blankRow, type FittedRow, fitLine, fitMeasuredLine, type RowFitStats } from "../text/layout.ts";

/** Column layout of a message marker for a width and output padding. */
export interface MarkerLayout {
	/** Columns left of the text; the marker sits in column 0. */
	readonly left: number;
	/** Columns reserved right of the text. */
	readonly right: number;
	/** The width the marked content is rendered at. */
	readonly contentWidth: number;
}

/** `left = max(p + 1, 2)` clamped to `W - 1`, `right = min(p, W - left - 1)`. */
export function markerLayout(width: number, outputPad: number): MarkerLayout {
	if (width <= 0) return { left: 0, right: 0, contentWidth: 0 };
	const left = Math.min(Math.max(outputPad + 1, 2), width - 1);
	const right = Math.max(0, Math.min(outputPad, width - left - 1));
	return { left, right, contentWidth: width - left - right };
}

// Visible base characters make the marker decision without a separate width measurement.
const VISIBLE_BASE =
	/[[\p{Letter}\p{Number}\p{Punctuation}\p{Symbol}\p{Space_Separator}\t]--\p{Default_Ignorable_Code_Point}]/v;

const PRINTABLE_ASCII = /^[ -~]+$/;

interface MarkedRow {
	readonly input: string;
	readonly markedBefore: boolean;
	readonly markedAfter: boolean;
	readonly output: FittedRow;
}

/** Reuses the final layout of unchanged markdown rows at the same position. */
export class MarkerRows {
	private width?: number;
	private marker?: string;
	private left?: number;
	private right?: number;
	private readonly previous: MarkedRow[] = [];

	render(
		content: readonly string[],
		marker: string,
		layout: MarkerLayout,
		width: number,
		stats: RowFitStats,
	): FittedRow[] {
		if (this.width !== width || this.marker !== marker || this.left !== layout.left || this.right !== layout.right) {
			this.previous.length = 0;
			this.width = width;
			this.marker = marker;
			this.left = layout.left;
			this.right = layout.right;
		}
		return applyMarker(content, marker, layout, width, stats, this.previous);
	}
}

/** Indents each row and adds the marker to the first visible one. */
export function applyMarker(
	content: readonly string[],
	marker: string,
	layout: MarkerLayout,
	width: number,
	stats: RowFitStats,
	previous?: MarkedRow[],
): FittedRow[] {
	const indent = blankRow(layout.left);
	const prefix = marker + blankRow(layout.left - 1);
	const suffix = blankRow(layout.right);
	const rows: FittedRow[] = [];
	let marked = false;
	for (let index = 0; index < content.length; index++) {
		const input = content[index] ?? "";
		const row = previous?.[index];
		if (row?.input === input && row.markedBefore === marked) {
			marked = row.markedAfter;
			rows.push(row.output);
			continue;
		}
		const markedBefore: boolean = marked;
		let output: FittedRow;
		if (input === "") {
			output = blankRow(width);
		} else if (marked || layout.left === 0) {
			output = fitLine(indent + input + suffix, width, stats);
		} else {
			const text = stripTerminalSequences(input);
			marked = text !== "" && (VISIBLE_BASE.test(text) || visibleWidth(input) > 0);
			const line = (marked ? prefix : indent) + input + suffix;
			// Printable ASCII cannot change grapheme widths across either gutter.
			if (PRINTABLE_ASCII.test(text)) {
				stats.rowMeasurements++;
				output = fitMeasuredLine(line, width, text.length + layout.left + layout.right);
			} else {
				output = fitLine(line, width, stats);
			}
		}
		if (previous) previous[index] = { input, markedBefore, markedAfter: marked, output };
		rows.push(output);
	}
	if (previous) previous.length = content.length;
	return rows;
}
