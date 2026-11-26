import { markerLayout } from "../primitives/marker.ts";
import { formatLiveDuration, formatPreciseDuration } from "../text/format.ts";
import { appendRows, blankRow, type FittedRow } from "../text/layout.ts";
import type { RenderContext } from "./context.ts";
import type { EntryState } from "./entry-state.ts";
import type { AssistantItem } from "./items.ts";
import { ASSISTANT_TEXT, thinkingText } from "./markdown-styles.ts";
import { noticeRows } from "./notices.ts";

/** U+283F, the assistant answer marker. */
export const ASSISTANT_MARKER = "⠿";

type Block = AssistantItem["content"][number];

/**
 * An assistant message: a leading blank row when anything is visible, every non-blank text block as `⠿ text`,
 * thinking runs as `* Thinking` / `* Thought` headings (with the text when expanded), then the stop notice.
 */
export function renderAssistantMessage(item: AssistantItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const rows: FittedRow[] = [];
	const blocks = item.content;
	if (blocks.some((block) => isVisible(block, ctx.hideThinking))) rows.push(blankRow(ctx.width));
	let index = 0;
	while (index < blocks.length) {
		const block = blocks[index];
		if (block?.type === "thinking") {
			const runStart = index;
			const texts: string[] = [];
			for (let next = blocks[index]; next?.type === "thinking"; next = blocks[++index]) {
				if (next.thinking.trim() !== "") texts.push(next.thinking.trim());
			}
			if (texts.length === 0 || ctx.hideThinking) continue;
			const rest = blocks.slice(index);
			if (runStart > 0) rows.push(blankRow(ctx.width));
			appendRows(rows, thinkingRows(item, state, ctx, texts.join("\n\n"), runStart, rest));
			if (rest.some((next) => isVisible(next, ctx.hideThinking))) rows.push(blankRow(ctx.width));
			continue;
		}
		if (block?.type === "text" && block.text.trim() !== "")
			appendRows(rows, textBlockRows(item, state, ctx, index, block.text));
		index++;
	}
	if (!item.streaming) state.clearStreamingFits();
	return [...rows, ...stopRows(item, ctx)];
}

/** Whether the message is still thinking: streaming, and no text or tool call has followed the last thinking. */
export function isThinkingRunning(item: AssistantItem): boolean {
	if (!item.streaming) return false;
	const lastThinking = item.content.findLastIndex((block) => block.type === "thinking");
	if (lastThinking < 0) return false;
	return !item.content
		.slice(lastThinking + 1)
		.some((block) => block.type === "toolCall" || (block.type === "text" && block.text.trim() !== ""));
}

function isVisible(block: Block, hideThinking: boolean): boolean {
	if (block.type === "text") return block.text.trim() !== "";
	if (block.type === "thinking") return !hideThinking && block.thinking.trim() !== "";
	return false;
}

function textBlockRows(
	item: AssistantItem,
	state: EntryState,
	ctx: RenderContext,
	index: number,
	text: string,
): FittedRow[] {
	const layout = markerLayout(ctx.width, ctx.env.outputPad);
	const slot = `text-${index}`;
	const markdown = state.markdown(slot, ASSISTANT_TEXT);
	const content = markdown.renderRows(ctx.theme, text.trim(), item.streaming, layout.contentWidth);
	return state.fitMarkdown(
		slot,
		content,
		item.streaming,
		ctx.width,
		ctx.rowFitStats,
		ctx.theme.fg("text", ASSISTANT_MARKER),
		layout,
	);
}

function thinkingRows(
	item: AssistantItem,
	state: EntryState,
	ctx: RenderContext,
	text: string,
	runStart: number,
	rest: readonly Block[],
): FittedRow[] {
	const { theme, width } = ctx;
	const isLastRun = !rest.some((block) => block.type === "thinking");
	const running = isLastRun && isThinkingRunning(item);
	let heading = `${theme.fg("muted", "*")} ${theme.fg("muted", running ? "Thinking" : !ctx.expanded && ctx.hiddenThinkingLabel !== undefined ? ctx.hiddenThinkingLabel : "Thought")}`;
	const duration = thinkingDuration(item, running, isLastRun, ctx.frame.now);
	if (duration !== undefined) {
		heading += ` ${theme.fg("dim", "(")}${theme.fg("thinkingText", duration)}${theme.fg("dim", ")")}`;
	}
	if (!running) heading += theme.fg("dim", ` (${ctx.keys.expand} to ${ctx.expanded ? "collapse" : "expand"})`);
	const rows = [state.fitThinkingHeading(runStart, heading, item.streaming, width, ctx.rowFitStats)];
	if (!ctx.expanded) return rows;
	const padding = Math.max(ctx.env.outputPad + 1, 2);
	const slot = `thinking-${runStart}`;
	const markdown = state.markdown(slot, thinkingText(padding));
	const content = markdown.renderRows(theme, text, item.streaming, width);
	return [...rows, ...state.fitMarkdown(slot, content, item.streaming, width, ctx.rowFitStats)];
}

function thinkingDuration(item: AssistantItem, running: boolean, isLastRun: boolean, now: number): string | undefined {
	if (running)
		return item.thinkingStartedAt === undefined ? undefined : formatLiveDuration(now - item.thinkingStartedAt);
	if (!isLastRun || item.thinkingDurationMs === undefined) return undefined;
	return formatPreciseDuration(item.thinkingDurationMs);
}

/** The notice under an incomplete message; tool rows report aborts and errors themselves. */
function stopRows(item: AssistantItem, ctx: RenderContext): FittedRow[] {
	const text = stopText(item);
	if (text === undefined) return [];
	return [blankRow(ctx.width), ...noticeRows(ctx, "error", text, ctx.env.outputPad)];
}

function stopText(item: AssistantItem): string | undefined {
	if (item.stopReason === "length") return "Response was truncated before completion.";
	if (item.content.some((block) => block.type === "toolCall")) return undefined;
	if (item.stopReason === "aborted") {
		const retries = item.retryAttempts ?? 0;
		if (retries > 0) return `Aborted after ${retries} retry ${retries === 1 ? "attempt" : "attempts"}`;
		const message = item.errorMessage;
		return message && message !== "Request was aborted" ? message : "Operation aborted";
	}
	if (item.stopReason === "error") return `Error: ${item.errorMessage || "Unknown error"}`;
	return undefined;
}
