import type { Component } from "@better-pi/tui";
import { type AnimationDemand, type FrameClock, mergeDemand, NO_ANIMATION } from "../status/scheduler.ts";
import { blankRow, fitLines } from "../text/layout.ts";
import type { Theme } from "../theme/theme.ts";
import type { KeybindingHints } from "../types.ts";
import { type ChatEnvironment, type ChatKeys, DEFAULT_CHAT_KEYS, type RenderContext } from "./context.ts";
import { EntryState } from "./entry-state.ts";
import type { TranscriptItem } from "./items.ts";
import { itemAnimation, itemTimeKey, renderItem } from "./render-item.ts";

export interface TranscriptOptions {
	readonly theme: Theme;
	readonly clock: FrameClock;
	readonly hints: KeybindingHints;
	readonly env: ChatEnvironment;
	readonly keys?: ChatKeys;
	/** Called when an element asks to be redrawn on its own (an extension renderer's `invalidate`). */
	readonly onInvalidate?: () => void;
}

/** Public counters, for diagnostics and the tests that pin the rendering cost. */
export interface TranscriptStats {
	/** Element renders: an element is rendered only when its revision, the width, theme or expansion changed. */
	itemRenders: number;
	/** Calls of `render` that had to assemble rows anew. */
	compositions: number;
}

interface Entry {
	item: TranscriptItem;
	index: number;
	state: EntryState;
	/** Raised by the element itself (extension `invalidate`), in addition to the item's own revision. */
	localRevision: number;
	animation: AnimationDemand;
	key?: string;
	lines: readonly string[];
}

/**
 * The transcript view. Elements are kept by id with their rendered rows; a render re-renders only elements whose
 * revision, animation phase, width, theme or expansion changed, and re-assembles rows only from the first changed
 * element on. Finalized elements keep their row arrays, so appending to a long transcript renders one element.
 * Updates only mark elements dirty; the rows are built once per frame, when the renderer calls `render`.
 */
export class Transcript implements Component {
	readonly stats: TranscriptStats = { itemRenders: 0, compositions: 0 };
	private readonly clock: FrameClock;
	private readonly hints: KeybindingHints;
	private readonly env: ChatEnvironment;
	private readonly keys: ChatKeys;
	private readonly onInvalidate: (() => void) | undefined;
	private readonly byId = new Map<string, Entry>();
	private readonly live = new Set<Entry>();
	private entries: Entry[] = [];
	private theme: Theme;
	private expanded = false;
	private hideThinking = false;
	/** Raised whenever every element must render again (width, theme, expansion, thinking visibility). */
	private generation = 0;
	private renderedWidth = -1;
	private rows: string[] = [];
	private offsets: number[] = [];
	/** Index of the first element whose rows changed since the last composition; infinite when none did. */
	private dirtyFrom = 0;
	private result: readonly string[] = [];
	/** The element being rendered; its own renderers asking for a redraw while it renders are ignored. */
	private rendering: Entry | undefined;

	constructor(options: TranscriptOptions) {
		this.theme = options.theme;
		this.clock = options.clock;
		this.hints = options.hints;
		this.env = options.env;
		this.keys = options.keys ?? DEFAULT_CHAT_KEYS;
		this.onInvalidate = options.onInvalidate;
	}

	/** Adds an element at the end, or replaces the element with the same id when its revision differs. */
	upsert(item: TranscriptItem): void {
		const existing = this.byId.get(item.id);
		if (existing === undefined) {
			const entry = this.createEntry(item, this.entries.length);
			this.entries.push(entry);
			this.byId.set(item.id, entry);
			this.track(entry);
			this.markDirty(entry.index);
			return;
		}
		if (existing.item.revision === item.revision && existing.item.kind === item.kind) return;
		if (existing.item.kind !== item.kind) existing.state = new EntryState(() => this.invalidateEntry(existing));
		existing.item = item;
		this.track(existing);
		this.markDirty(existing.index);
	}

	remove(id: string): void {
		const entry = this.byId.get(id);
		if (entry === undefined) return;
		this.byId.delete(id);
		this.live.delete(entry);
		this.entries.splice(entry.index, 1);
		for (let index = entry.index; index < this.entries.length; index++) {
			const following = this.entries[index];
			if (following) following.index = index;
		}
		this.markDirty(entry.index);
	}

	/** Removes every element. */
	clear(): void {
		this.byId.clear();
		this.live.clear();
		this.entries = [];
		this.markDirty(0);
	}

	/** The global expand toggle; applies to every expandable element. */
	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.invalidate();
	}

	setHideThinking(hide: boolean): void {
		if (this.hideThinking === hide) return;
		this.hideThinking = hide;
		this.invalidate();
	}

	setTheme(theme: Theme): void {
		if (this.theme === theme) return;
		this.theme = theme;
		// Whether a status message shimmers depends on the theme's colour depth.
		for (const entry of this.entries) this.track(entry);
		this.invalidate();
	}

	/** What the animated elements need from the scheduler. */
	animationDemand(): AnimationDemand {
		return this.live.size === 0 ? NO_ANIMATION : mergeDemand(...[...this.live].map((entry) => entry.animation));
	}

	render(width: number): readonly string[] {
		if (width !== this.renderedWidth) {
			this.renderedWidth = width;
			this.generation++;
			this.markDirty(0);
		}
		const ctx = this.context(width);
		for (const entry of this.live) {
			if (entry.key !== this.entryKey(entry, ctx)) this.markDirty(entry.index);
		}
		if (this.dirtyFrom !== Number.POSITIVE_INFINITY) this.compose(ctx);
		return this.result;
	}

	invalidate(): void {
		this.generation++;
		this.markDirty(0);
	}

	private compose(ctx: RenderContext): void {
		this.stats.compositions++;
		const start = Math.min(this.dirtyFrom, this.entries.length);
		this.rows.length = this.offsets[start] ?? this.rows.length;
		this.offsets.length = start;
		for (let index = start; index < this.entries.length; index++) {
			const entry = this.entries[index];
			if (entry === undefined) continue;
			this.offsets.push(this.rows.length);
			// A user message brings no blank row of its own: it gets one unless it opens the transcript.
			if (entry.item.kind === "user" && index > 0) this.rows.push(blankRow(ctx.width));
			for (const line of this.entryLines(entry, ctx)) this.rows.push(line);
		}
		this.dirtyFrom = Number.POSITIVE_INFINITY;
		this.result = this.rows.slice();
	}

	private entryLines(entry: Entry, ctx: RenderContext): readonly string[] {
		const key = this.entryKey(entry, ctx);
		if (entry.key === key) return entry.lines;
		this.stats.itemRenders++;
		this.rendering = entry;
		try {
			entry.lines = Object.freeze(fitLines(renderItem(entry.item, entry.state, ctx), ctx.width));
		} finally {
			this.rendering = undefined;
		}
		entry.key = key;
		return entry.lines;
	}

	private entryKey(entry: Entry, ctx: RenderContext): string {
		return `${this.generation}|${entry.item.revision}|${entry.localRevision}|${itemTimeKey(entry.item, entry.animation, ctx.frame)}`;
	}

	private context(width: number): RenderContext {
		return {
			theme: this.theme,
			width,
			expanded: this.expanded,
			hideThinking: this.hideThinking,
			frame: this.clock.current(),
			keys: this.keys,
			hints: this.hints,
			env: this.env,
		};
	}

	private createEntry(item: TranscriptItem, index: number): Entry {
		const entry: Entry = {
			item,
			index,
			state: new EntryState(() => this.invalidateEntry(entry)),
			localRevision: 0,
			animation: NO_ANIMATION,
			lines: [],
		};
		return entry;
	}

	private invalidateEntry(entry: Entry): void {
		// A renderer that invalidates while it renders would otherwise redraw itself on every frame.
		if (this.rendering === entry || this.byId.get(entry.item.id) !== entry) return;
		entry.localRevision++;
		this.markDirty(entry.index);
		this.onInvalidate?.();
	}

	private track(entry: Entry): void {
		entry.animation = itemAnimation(entry.item, this.theme);
		const animated = entry.animation.shimmer || entry.animation.blink || entry.animation.timers;
		if (animated) this.live.add(entry);
		else this.live.delete(entry);
	}

	private markDirty(index: number): void {
		this.dirtyFrom = Math.min(this.dirtyFrom, index);
	}
}
