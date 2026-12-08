import type { Theme } from "../../config/index.ts";
import { isIndicatorAnimated, renderIndicator } from "../status/indicator.ts";
import type { AnimationDemand, FrameTime } from "../status/scheduler.ts";
import { NO_ANIMATION } from "../status/scheduler.ts";
import { blankRow, type FittedRow } from "../text/layout.ts";
import { isThinkingRunning, renderAssistantMessage } from "./assistant-message.ts";
import { renderBashMode } from "./bash-mode.ts";
import type { RenderContext } from "./context.ts";
import { renderCustomMessage } from "./custom-message.ts";
import type { EntryState } from "./entry-state.ts";
import { exploreState, exploreTotals, isExploreSettled, renderExploreBlock } from "./explore-block.ts";
import type { TranscriptItem } from "./items.ts";
import { renderBranchSummary, renderCompaction, renderSkill } from "./message-blocks.ts";
import { renderNotice } from "./notices.ts";
import { renderToolRow } from "./tools/tool-row.ts";
import { renderUserMessage } from "./user-message.ts";

/** The rows of one transcript element, including its leading blank row (a user message has none of its own). */
export function renderItem(item: TranscriptItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	switch (item.kind) {
		case "user":
			return renderUserMessage(item, state, ctx);
		case "assistant":
			return renderAssistantMessage(item, state, ctx);
		case "tool":
			return renderToolRow(item, state, ctx);
		case "explore":
			return renderExploreBlock(item, ctx);
		case "bashMode":
			return renderBashMode(item, ctx);
		case "compaction":
			return renderCompaction(item, state, ctx);
		case "branchSummary":
			return renderBranchSummary(item, state, ctx);
		case "skill":
			return renderSkill(item, state, ctx);
		case "custom":
			return renderCustomMessage(item, state, ctx);
		case "notice":
			return renderNotice(item, ctx);
		case "compactionProgress":
			return [
				blankRow(ctx.width),
				...renderIndicator(
					ctx.theme,
					{ kind: "compaction", startedAt: item.startedAt, reason: item.reason },
					ctx.frame.now,
					ctx.width,
					{ interruptKey: ctx.keys.interrupt, terminalBackground: ctx.env.terminalBackground },
				),
			];
	}
}

/** What an element needs animated: a blinking running dot, a shimmer, a running time. */
export function itemAnimation(item: TranscriptItem, theme: Theme): AnimationDemand {
	switch (item.kind) {
		case "assistant":
			return { ...NO_ANIMATION, timers: isThinkingRunning(item) && item.thinkingStartedAt !== undefined };
		case "tool": {
			const running = item.status === "running";
			// Only the built-in shell look shows a running time; other rows need no clock frames.
			const showsTime = (item.toolName === "bash" || item.toolName === "powershell") && item.renderers === undefined;
			return { shimmer: false, blink: running, timers: running && showsTime && item.startedAt !== undefined };
		}
		case "explore":
			return {
				shimmer: false,
				blink: exploreState(item) === "running" || exploreTotals(item).running > 0,
				timers: !isExploreSettled(item) && item.startedAt !== undefined,
			};
		case "bashMode":
			return { ...NO_ANIMATION, blink: item.status === "running" };
		case "compactionProgress":
			return {
				shimmer: isIndicatorAnimated(theme, { kind: "compaction", startedAt: item.startedAt, reason: item.reason }),
				blink: false,
				timers: true,
			};
		default:
			return NO_ANIMATION;
	}
}

/**
 * The part of a frame time an animated element's rows depend on: the blink phase for running dots, the elapsed
 * second for running times, every frame for a shimmer. Static elements depend on none (empty key).
 */
export function itemTimeKey(item: TranscriptItem, animation: AnimationDemand, frame: FrameTime): string {
	if (animation.shimmer) return `${frame.now}`;
	const blink = animation.blink ? (frame.blinkOn ? "on" : "off") : "";
	const start = animation.timers ? startTime(item) : undefined;
	const second = start === undefined ? "" : `${Math.floor((frame.now - start) / 1000)}`;
	return `${blink}|${second}`;
}

function startTime(item: TranscriptItem): number | undefined {
	switch (item.kind) {
		case "assistant":
			return item.thinkingStartedAt;
		case "tool":
		case "explore":
			return item.startedAt;
		case "compactionProgress":
			return item.startedAt;
		default:
			return undefined;
	}
}
