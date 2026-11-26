import { Image, imageFallback } from "@notagent-lite/tui";
import { dotHeading } from "../../primitives/dot.ts";
import { BODY_COLUMN, toolHeader } from "../../primitives/tool-header.ts";
import { appendRows, blankRow, type FittedRow, indentLines, textRows } from "../../text/layout.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { hasTextOutput } from "./parts.ts";

/** What a tool contributes to the common dot-style tool block. */
export interface ToolBlockParts {
	/** Renders the call text at a width; absent for tools without a call renderer, whose result is hoisted. */
	readonly call?: (width: number) => readonly string[];
	/** Styled metadata after the call: diff counts, the running time of a command. */
	readonly suffix?: string;
	/** Renders the result body at a width; absent while there is nothing to show. */
	readonly result?: (width: number) => readonly string[];
	/** Rows after the result, before the collapse hint (the argument JSON of tools without a definition). */
	readonly trailer?: readonly FittedRow[];
}

/**
 * The tool block (specification 4.4): a blank row, the heading row with the call text, the result in the body
 * column (wrapped at `W - 4`), `(ctrl+o to collapse)` when expanded with text output, then images.
 */
export function toolBlock(item: ToolItem, state: EntryState, ctx: RenderContext, parts: ToolBlockParts): FittedRow[] {
	const { theme, width } = ctx;
	const heading = dotHeading(theme, item.toolName, item.status, ctx.frame.blinkOn);
	const rows = [blankRow(width)];
	const bodyWidth = Math.max(1, width - BODY_COLUMN * 2);
	if (parts.call) {
		appendRows(
			rows,
			toolHeader(
				theme,
				{ heading, renderContent: parts.call, parens: true, suffix: parts.suffix },
				width,
				ctx.rowFitStats,
			),
		);
		if (parts.result) appendRows(rows, indentLines(parts.result(bodyWidth), BODY_COLUMN, width, ctx.rowFitStats));
	} else {
		const hoisted = parts.result ?? (() => []);
		appendRows(
			rows,
			toolHeader(
				theme,
				{ heading, renderContent: hoisted, parens: false, suffix: parts.suffix },
				width,
				ctx.rowFitStats,
			),
		);
	}
	appendRows(rows, parts.trailer ?? []);
	if (ctx.expanded && hasTextOutput(item.result)) {
		appendRows(
			rows,
			textRows(theme.fg("muted", `(${ctx.keys.expand} to collapse)`), BODY_COLUMN, width, ctx.rowFitStats),
		);
	}
	return [...rows, ...imageRows(item, state, ctx)];
}

/** Each result image after a blank row, inset to the body column; a text fallback when images are off. */
function imageRows(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const images = (item.result?.content ?? []).flatMap((block) => (block.type === "image" ? [block] : []));
	const rows: FittedRow[] = [];
	images.forEach((image, index) => {
		rows.push(blankRow(ctx.width));
		if (!ctx.env.showImages) {
			appendRows(
				rows,
				textRows(ctx.theme.fg("toolOutput", imageFallback(image.mimeType)), BODY_COLUMN, ctx.width, ctx.rowFitStats),
			);
			return;
		}
		const key = `${index}:${image.mimeType}:${image.data.length}`;
		let component = state.images.get(key);
		if (component === undefined) {
			component = new Image(
				image.data,
				image.mimeType,
				{ fallbackColor: (text) => ctx.theme.fg("toolOutput", text) },
				{ maxWidthCells: ctx.env.imageWidthCells },
			);
			state.images.set(key, component);
		}
		appendRows(
			rows,
			indentLines(component.render(Math.max(1, ctx.width - BODY_COLUMN)), BODY_COLUMN, ctx.width, ctx.rowFitStats),
		);
	});
	return rows;
}
