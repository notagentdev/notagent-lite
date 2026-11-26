import { applyMarker, markerLayout } from "../primitives/marker.ts";
import type { FittedRow } from "../text/layout.ts";
import type { RenderContext } from "./context.ts";
import type { EntryState } from "./entry-state.ts";
import type { UserItem } from "./items.ts";
import { USER_TEXT } from "./markdown-styles.ts";

/** U+276F, the user message marker and editor prompt. */
export const USER_MARKER = "❯";

/**
 * `❯ text` with the message as markdown at `W - 3`, every row on `userMessageBg` across the full width. No
 * leading blank row: the transcript adds one when the message is not its first element.
 */
export function renderUserMessage(item: UserItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const { theme, width } = ctx;
	const layout = markerLayout(width, ctx.env.outputPad);
	const content = state.markdown("text", USER_TEXT).renderRows(theme, item.text, false, layout.contentWidth);
	const rows = applyMarker(content, theme.fg("text", USER_MARKER), layout, width, ctx.rowFitStats);
	return width <= 0 ? rows : rows.map((row) => theme.bg("userMessageBg", row) as FittedRow);
}
