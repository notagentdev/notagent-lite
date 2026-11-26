import type { IncrementalComponent } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { type AnimationDemand, type FrameClock, mergeDemand, NO_ANIMATION } from "../status/scheduler.ts";
import { blankRow, type FittedRow, type RowFitStats } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";
import type { KeybindingHints } from "../types.ts";
import { type ChatEnvironment, type ChatKeys, DEFAULT_CHAT_KEYS, type RenderContext } from "./context.ts";
import { EntryState } from "./entry-state.ts";
import type { ExploreEntry, ExploreItem, TranscriptItem } from "./items.ts";
import { neutralizeExploreEntry, neutralizeItem } from "./neutralize-item.ts";
import { itemAnimation, itemTimeKey, renderItem } from "./render-item.ts";

export interface TranscriptOptions {
	readonly theme: Theme;
	/** Mark user rows for the fullscreen renderer's prompt-jump actions. */
	readonly markPrompts?: boolean;
	readonly clock: FrameClock;
	readonly hints: KeybindingHints;
	readonly env: ChatEnvironment;
	readonly keys?: ChatKeys;
	/** Called when an element asks to be redrawn on its own (an extension renderer's `invalidate`). */
	readonly onInvalidate?: () => void;
	/** Called when an extension's renderer throws; `source` names the tool or message type and the stage. */
	readonly onRenderError?: (error: Error, source: string) => void;
}

/** Public counters, for diagnostics and the tests that pin the rendering cost. */
export interface TranscriptStats extends RowFitStats {
	/** Element renders: an element is rendered only when its revision, the width, theme or expansion changed. */
	itemRenders: number;
	/** Frames that had to assemble rows anew. */
	compositions: number;
	/** Rows written into the document: bounded by the changed tail, not by the transcript's length. */
	rowsWritten: number;
	exploreEntriesUpdated: number;
}

interface Entry {
	item: TranscriptItem;
	index: number;
	state: EntryState;
	/** Raised by the element itself (extension `invalidate`), in addition to the item's own revision. */
	localRevision: number;
	animation: AnimationDemand;
	key?: string;
	lines: readonly FittedRow[];
}

/**
 * The transcript view. Elements are kept by id with their rendered rows; a render re-renders only elements whose
 * revision, animation phase, width, theme or expansion changed, and re-assembles rows only from the first changed
 * element on. Finalized elements keep their row arrays, so appending to a long transcript renders one element.
 * Updates only mark elements dirty; the rows are built once per frame, when the renderer calls `render`.
 */
export class Transcript implements IncrementalComponent {
	readonly stats: TranscriptStats = {
		itemRenders: 0,
		compositions: 0,
		rowsWritten: 0,
		exploreEntriesUpdated: 0,
		rowMeasurements: 0,
	};
	private readonly clock: FrameClock;
	private readonly hints: KeybindingHints;
	private readonly env: ChatEnvironment;
	private readonly keys: ChatKeys;
	private readonly onInvalidate: (() => void) | undefined;
	private readonly onRenderError: ((error: Error, source: string) => void) | undefined;
	private readonly byId = new Map<string, Entry>();
	private readonly live = new Set<Entry>();
	private readonly exploreEntries = new Map<string, ExploreEntry[]>();
	private entries: Entry[] = [];
	private theme: Theme;
	private expanded = false;
	private hideThinking = false;
	private hiddenThinkingLabel?: string;
	private readonly markPrompts: boolean;
	/** Raised whenever every element must render again (width, theme, expansion, thinking visibility). */
	private generation = 0;
	private renderedWidth = -1;
	private rows: FittedRow[] = [];
	/** Start row of every element's rows (its leading blank row included). */
	private offsets: number[] = [];
	/** The element whose rows start at each offset, so a shifted element is not mistaken for an unchanged one. */
	private owners: Entry[] = [];
	/** Index of the first element whose rows changed since the last composition; infinite when none did. */
	private dirtyFrom = 0;
	/** A copy of all rows for `render`, made only when a full replay is asked for. */
	private full: readonly string[] | undefined;
	/** The next incremental frame must be a full replay (after `invalidate()` or a width change). */
	private fullReplay = true;
	private firstVisibleRow = 0;
	/** The element being rendered; its own renderers asking for a redraw while it renders are ignored. */
	private rendering: Entry | undefined;

	constructor(options: TranscriptOptions) {
		this.theme = options.theme;
		this.markPrompts = options.markPrompts ?? false;
		this.clock = options.clock;
		this.hints = options.hints;
		this.env = options.env;
		this.keys = options.keys ?? DEFAULT_CHAT_KEYS;
		this.onInvalidate = options.onInvalidate;
		this.onRenderError = options.onRenderError;
	}

	/**
	 * Adds an element at the end, or replaces the element with the same id when its revision differs. Outside text
	 * in the item is neutralised here, on entry; the components format only what passed this point.
	 */
	upsert(incoming: TranscriptItem): void {
		const existing = this.byId.get(incoming.id);
		if (existing !== undefined && existing.item.revision === incoming.revision && existing.item.kind === incoming.kind)
			return;
		this.exploreEntries.delete(incoming.id);
		this.commitItem(neutralizeItem(incoming));
	}

	/** Apply changed positions in a streaming exploration without copying settled entries. */
	updateExplore(item: ExploreItem, positions: ReadonlySet<number>): void {
		let entries = this.exploreEntries.get(item.id);
		if (entries === undefined) {
			entries = item.entries.map(neutralizeExploreEntry);
			this.exploreEntries.set(item.id, entries);
			this.stats.exploreEntriesUpdated += entries.length;
		} else {
			for (const position of positions) {
				const entry = item.entries[position];
				if (entry) {
					entries[position] = neutralizeExploreEntry(entry);
					this.stats.exploreEntriesUpdated++;
				}
			}
		}
		this.commitItem({ ...item, entries });
	}

	private commitItem(item: TranscriptItem): void {
		const existing = this.byId.get(item.id);
		if (existing === undefined) {
			const entry = this.createEntry(item, this.entries.length);
			this.entries.push(entry);
			this.byId.set(item.id, entry);
			this.track(entry);
			this.markDirty(entry.index);
			return;
		}
		if (existing.item.kind !== item.kind) existing.state = new EntryState(() => this.invalidateEntry(existing));
		existing.item = item;
		this.track(existing);
		this.markDirty(existing.index);
	}

	remove(id: string): void {
		const entry = this.byId.get(id);
		if (entry === undefined) return;
		this.byId.delete(id);
		this.exploreEntries.delete(id);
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
		this.exploreEntries.clear();
		this.live.clear();
		this.entries = [];
		this.markDirty(0);
	}

	/** The global expand toggle; applies to every expandable element. */
	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.rerenderAll();
	}

	setHideThinking(hide: boolean): void {
		if (this.hideThinking === hide) return;
		this.hideThinking = hide;
		this.rerenderAll();
	}

	setHiddenThinkingLabel(label?: string): void {
		const clean = label === undefined ? undefined : sanitizeLine(label);
		if (this.hiddenThinkingLabel === clean) return;
		this.hiddenThinkingLabel = clean;
		for (const entry of this.entries) {
			if (entry.item.kind !== "assistant" || !entry.item.content.some((part) => part.type === "thinking")) continue;
			entry.localRevision++;
			this.markDirty(entry.index);
		}
	}

	setTheme(theme: Theme): void {
		if (this.theme === theme) return;
		this.theme = theme;
		// Whether a status message shimmers depends on the theme's colour depth.
		for (const entry of this.entries) this.track(entry);
		this.rerenderAll();
	}

	/**
	 * The first transcript row on screen. Rows above it are in the terminal's scrollback, where nothing can be
	 * repainted: elements that end above it stop animating (a running dot keeps its last phase).
	 */
	setFirstVisibleRow(row: number): void {
		this.firstVisibleRow = Math.max(0, row);
	}

	/** What the animated elements on screen need from the scheduler. */
	animationDemand(): AnimationDemand {
		const visible = [...this.live].filter((entry) => !this.isAboveViewport(entry));
		return visible.length === 0 ? NO_ANIMATION : mergeDemand(...visible.map((entry) => entry.animation));
	}

	/** Every row of the transcript, for a full replay. */
	render(width: number): readonly string[] {
		this.update(width);
		this.fullReplay = false;
		this.full ??= this.rows.slice();
		return this.full;
	}

	/**
	 * The rows that changed since the previous frame: rows `[0, settledRows)` are as before, `tail` holds the rest.
	 * Only the changed elements are rendered and only the rows from the first change on are copied. After
	 * `invalidate()` or a width change the answer is a full replay (`settledRows` 0).
	 */
	renderIncremental(width: number): { settledRows: number; tail: readonly string[] } {
		const changedRow = this.update(width);
		const settledRows = this.fullReplay ? 0 : changedRow;
		this.fullReplay = false;
		return { settledRows, tail: this.rows.slice(settledRows) };
	}

	/** Forgets every rendered row: the next frame renders all elements and is a full replay. */
	invalidate(): void {
		this.rerenderAll();
		this.fullReplay = true;
	}

	private rerenderAll(): void {
		this.generation++;
		this.markDirty(0);
	}

	/** Brings the rows up to date for this frame; returns the first row that changed (the row count when none did). */
	private update(width: number): number {
		if (width !== this.renderedWidth) {
			this.renderedWidth = width;
			this.generation++;
			this.fullReplay = true;
			this.markDirty(0);
		}
		const ctx = this.context(width);
		for (const entry of this.live) {
			if (!this.isAboveViewport(entry) && entry.key !== this.entryKey(entry, ctx)) this.markDirty(entry.index);
		}
		if (this.dirtyFrom === Number.POSITIVE_INFINITY) return this.rows.length;
		return this.compose(ctx);
	}

	/**
	 * Re-assembles rows from the first dirty element. Elements whose rows come out unchanged at the same place are
	 * left as they are; from the first real change on, rows are written anew.
	 */
	private compose(ctx: RenderContext): number {
		this.stats.compositions++;
		this.full = undefined;
		let row = this.offsets[Math.min(this.dirtyFrom, this.entries.length)] ?? this.rows.length;
		let changedRow: number | undefined;
		for (let index = Math.min(this.dirtyFrom, this.entries.length); index < this.entries.length; index++) {
			const entry = this.entries[index];
			if (entry === undefined) continue;
			const rerendered = this.renderEntry(entry, ctx);
			// A user message brings no blank row of its own: it gets one unless it opens the transcript.
			const lead = entry.item.kind === "user" && index > 0 ? 1 : 0;
			const length = lead + entry.lines.length;
			if (changedRow === undefined) {
				const end = this.offsets[index + 1] ?? this.rows.length;
				if (
					this.owners[index] === entry &&
					this.offsets[index] === row &&
					end - row === length &&
					(!rerendered || this.sameRows(row + lead, entry.lines))
				) {
					row += length;
					continue;
				}
				changedRow = row;
				this.rows.length = row;
				this.offsets.length = index;
				this.owners.length = index;
			}
			this.offsets.push(this.rows.length);
			this.owners.push(entry);
			if (lead === 1) this.rows.push(blankRow(ctx.width));
			for (const line of entry.lines) this.rows.push(line);
			this.stats.rowsWritten += length;
		}
		if (changedRow === undefined && row < this.rows.length) {
			// Elements at the end were removed.
			changedRow = row;
			this.rows.length = row;
		}
		this.offsets.length = this.entries.length;
		this.owners.length = this.entries.length;
		this.dirtyFrom = Number.POSITIVE_INFINITY;
		return changedRow ?? this.rows.length;
	}

	private sameRows(start: number, lines: readonly string[]): boolean {
		for (let index = 0; index < lines.length; index++) {
			if (this.rows[start + index] !== lines[index]) return false;
		}
		return true;
	}

	/** Renders an element when its key changed; returns whether it did. */
	private renderEntry(entry: Entry, ctx: RenderContext): boolean {
		const key = this.entryKey(entry, ctx);
		if (entry.key === key) return false;
		this.stats.itemRenders++;
		this.rendering = entry;
		try {
			const lines = renderItem(entry.item, entry.state, ctx);
			const first = lines[0];
			if (this.markPrompts && entry.item.kind === "user" && first !== undefined)
				lines[0] = `\x1b]133;A\x07${first}` as FittedRow;
			entry.lines = Object.freeze(lines);
		} finally {
			this.rendering = undefined;
		}
		entry.key = key;
		return true;
	}

	private isAboveViewport(entry: Entry): boolean {
		if (this.firstVisibleRow === 0 || entry.index >= this.dirtyFrom) return false;
		const end = this.offsets[entry.index + 1] ?? this.rows.length;
		return end <= this.firstVisibleRow;
	}

	private entryKey(entry: Entry, ctx: RenderContext): string {
		return `${this.generation}|${entry.item.revision}|${entry.localRevision}|${itemTimeKey(entry.item, entry.animation, ctx.frame)}`;
	}

	private context(width: number): RenderContext {
		return {
			theme: this.theme,
			width,
			rowFitStats: this.stats,
			expanded: this.expanded,
			hideThinking: this.hideThinking,
			hiddenThinkingLabel: this.hiddenThinkingLabel,
			frame: this.clock.current(),
			keys: this.keys,
			hints: this.hints,
			env: this.env,
			reportError: (source, error) =>
				this.onRenderError?.(error instanceof Error ? error : new Error(String(error)), source),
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
