import { visibleWidth } from "@notagent-lite/tui";
import { blankRow, fitLine } from "../text/layout.ts";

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

/**
 * Places `marker` (already styled) in column 0 of the first visible content row and indents every other row by
 * `left` columns, so wrapped text stays aligned. Empty rows stay empty; rows are padded to `width`.
 */
export function applyMarker(content: readonly string[], marker: string, layout: MarkerLayout, width: number): string[] {
	let marked = false;
	return content.map((line) => {
		if (line === "") return blankRow(width);
		let prefix = blankRow(layout.left);
		if (!marked && layout.left > 0 && visibleWidth(line) > 0) {
			marked = true;
			prefix = marker + blankRow(layout.left - 1);
		}
		return fitLine(prefix + line + blankRow(layout.right), width);
	});
}
