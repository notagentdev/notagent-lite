import { badgeHeading } from "../primitives/dot.ts";
import { blankRow, type FittedRow, fitLines, textRows } from "../text/layout.ts";
import { oneLine, sanitizeText } from "../text/sanitize.ts";
import type { RenderContext } from "./context.ts";
import type { EntryState } from "./entry-state.ts";
import type { CustomItem } from "./items.ts";
import { MESSAGE_BODY } from "./markdown-styles.ts";
import { noticeRows } from "./notices.ts";

/**
 * An extension message (shown only when `display` is set): the extension's own renderer when it returns a
 * component, otherwise `● <Type>` with the text content as markdown in the body column. A renderer that throws
 * falls back to the default rendering and says so below it.
 */
export function renderCustomMessage(item: CustomItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const { message } = item;
	if (!message.display) return [];
	let failure: string | undefined;
	if (item.renderer) {
		try {
			const component = item.renderer(
				message,
				{
					expanded: ctx.expanded,
					outputPad: ctx.env.outputPad,
					keyText: ctx.hints.keyText,
					keyHint: ctx.hints.keyHint,
				},
				ctx.theme,
			);
			if (component) return [blankRow(ctx.width), ...fitLines(component.render(ctx.width), ctx.width, ctx.rowFitStats)];
		} catch (error) {
			ctx.reportError(`message renderer "${oneLine(message.customType)}"`, error);
			failure = `Message renderer for "${message.customType}" failed: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	return [
		blankRow(ctx.width),
		...textRows(badgeHeading(ctx.theme, oneLine(message.customType)), 0, ctx.width, ctx.rowFitStats),
		...fitLines(
			state.markdown("body", MESSAGE_BODY).renderRows(ctx.theme, text, false, ctx.width),
			ctx.width,
			ctx.rowFitStats,
		),
		...(failure === undefined ? [] : noticeRows(ctx, "error", sanitizeText(failure), 2)),
	];
}
