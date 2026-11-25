import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeText } from "../text/sanitize.ts";
import type { UiColor } from "../theme/tokens.ts";
import type { RenderContext } from "./context.ts";
import type { NoticeItem } from "./items.ts";

const NOTICE_STYLES: Readonly<Record<NoticeItem["level"], { prefix: string; color: UiColor }>> = {
	error: { prefix: "Error: ", color: "error" },
	warning: { prefix: "Warning: ", color: "warning" },
	status: { prefix: "", color: "dim" },
	failure: { prefix: "", color: "error" },
};

/** A blank row, then the notice text wrapped at `W - 2·padding`: error notices use the output padding, others 1. */
export function renderNotice(item: NoticeItem, ctx: RenderContext): string[] {
	const { prefix, color } = NOTICE_STYLES[item.level];
	const padding = item.level === "error" ? ctx.env.outputPad : 1;
	return [blankRow(ctx.width), ...noticeRows(ctx, color, prefix + sanitizeText(item.text), padding)];
}

/** Rows of a coloured notice text; the colour is applied per line so wrapped rows keep it. */
export function noticeRows(ctx: RenderContext, color: UiColor, text: string, padding: number): string[] {
	const styled = text
		.split("\n")
		.map((line) => ctx.theme.fg(color, line))
		.join("\n");
	return textRows(styled, padding, ctx.width);
}
