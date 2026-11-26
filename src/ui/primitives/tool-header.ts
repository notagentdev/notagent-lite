import { sliceByColumn, visibleWidth } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { appendRows, blankRow, type FittedRow, fitLine, type RowFitStats } from "../text/layout.ts";

/** Every row of a dot block after its heading row starts at this column. */
export const BODY_COLUMN = 2;

export interface ToolHeaderInput {
	/** The styled heading, `● Name`. */
	readonly heading: string;
	/** Renders the hoisted content at a given width: the call text, or the result for tools without a call renderer. */
	readonly renderContent: (width: number) => readonly string[];
	/** True for a call line, which is drawn in dim parentheses; a hoisted result has none. */
	readonly parens: boolean;
	/** Styled metadata after the call: diff counts, the running time of a command. */
	readonly suffix?: string;
}

/**
 * The heading and the first content line share one row: `● Name (first line) suffix`, with the other content lines
 * under it in the body column. The content is rendered at the width left beside the heading so the suffix stays
 * behind it. Empty content, or a heading that leaves no room, puts the heading on its own row.
 */
export function toolHeader(theme: Theme, input: ToolHeaderInput, width: number, stats: RowFitStats): FittedRow[] {
	if (width <= 0) return [];
	const suffix = input.suffix ? ` ${input.suffix}` : "";
	const overhead = visibleWidth(input.heading) + (input.parens ? 3 : 1) + visibleWidth(suffix);
	const contentWidth = width - overhead;
	if (contentWidth > 0) {
		const [first, ...rest] = input.renderContent(contentWidth);
		if (first !== undefined && visibleWidth(first.trimEnd()) > 0) {
			const hoisted = input.parens
				? `${theme.fg("dim", "(")}${first.trimEnd()}${theme.fg("dim", ")")}`
				: first.trimEnd();
			return [
				fitLine(`${input.heading} ${hoisted}${suffix}`, width, stats),
				...rest.map((line) => fitLine(underHeading(line, width), width, stats)),
			];
		}
	}
	const lines = width > BODY_COLUMN ? input.renderContent(width - BODY_COLUMN) : [];
	const rows = [fitLine(sliceByColumn(input.heading, 0, width, true), width, stats)];
	if (lines.some((line) => visibleWidth(line.trimEnd()) > 0))
		appendRows(
			rows,
			lines.map((line) => fitLine(underHeading(line, width), width, stats)),
		);
	if (input.suffix) rows.push(fitLine(underHeading(input.suffix, width), width, stats));
	return rows;
}

/** A content row moved to the body column and cut to the remaining width; blank rows stay blank. */
function underHeading(line: string, width: number): string {
	if (visibleWidth(line) === 0) return line;
	const inset = Math.min(BODY_COLUMN, width);
	return blankRow(inset) + sliceByColumn(line, 0, width - inset, true);
}
