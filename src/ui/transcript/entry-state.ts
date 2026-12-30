import type { Component, Image } from "@notagent-lite/tui";
import { ChatMarkdown, type MarkdownStyle } from "../markdown/chat-markdown.ts";
import { applyMarker, type MarkerLayout, MarkerRows } from "../primitives/marker.ts";
import { type FittedRow, fitHeading, type RowFitStats } from "../text/layout.ts";
import type { ChatEnvironment } from "./context.ts";

/** The components an extension renderer returned for one tool row, kept for `lastComponent` and shared state. */
export interface ExtensionSlots {
	/** Renderer state shared by `renderCall` and `renderResult` of one row (`context.state`). */
	readonly state: Record<string, unknown>;
	call?: Component;
	result?: Component;
}

/**
 * Presentation state one transcript entry keeps between renders: markdown components by slot (so a streaming
 * text re-parses only its tail), image components and the components extension renderers returned.
 */
export class EntryState {
	/** Redraws this entry; extension renderers call it through their context. */
	readonly invalidate: () => void;
	readonly extension: ExtensionSlots = { state: {} };
	/** Image components of a tool result, by position and content, so terminal image ids stay stable. */
	readonly images = new Map<string, Image>();
	private markedSlots?: Map<string, MarkerRows>;
	private thinkingHeadings?: Map<number, { input: string; width: number; output: FittedRow }>;
	private readonly markdownSlots = new Map<string, ChatMarkdown>();

	private readonly env?: ChatEnvironment;
	constructor(invalidate: () => void, env?: ChatEnvironment) {
		this.env = env;
		this.invalidate = invalidate;
	}

	/** The markdown component of a slot; created on first use with the slot's style. */
	markdown(slot: string, style: MarkdownStyle): ChatMarkdown {
		let markdown = this.markdownSlots.get(slot);
		if (markdown === undefined) {
			markdown = new ChatMarkdown(style, this.env);
			this.markdownSlots.set(slot, markdown);
		}
		return markdown;
	}

	clearStreamingFits(): void {
		this.markedSlots = undefined;
		this.thinkingHeadings = undefined;
	}

	/** Cache fitted rows only while a slot is streaming. */
	fitMarkdown(
		slot: string,
		content: readonly string[],
		streaming: boolean,
		width: number,
		stats: RowFitStats,
		marker = "",
		layout: MarkerLayout = { left: 0, right: 0, contentWidth: width },
	): FittedRow[] {
		let cached = this.markedSlots?.get(slot);
		if (streaming && cached === undefined) {
			cached = new MarkerRows();
			this.markedSlots ??= new Map();
			this.markedSlots.set(slot, cached);
		}
		return cached
			? cached.render(content, marker, layout, width, stats)
			: applyMarker(content, marker, layout, width, stats);
	}

	fitThinkingHeading(
		runStart: number,
		input: string,
		streaming: boolean,
		width: number,
		stats: RowFitStats,
	): FittedRow {
		const cached = this.thinkingHeadings?.get(runStart);
		if (cached?.input === input && cached.width === width) return cached.output;
		const output = fitHeading(input, width, stats);
		if (streaming) {
			this.thinkingHeadings ??= new Map();
			this.thinkingHeadings.set(runStart, { input, width, output });
		}
		return output;
	}
}
