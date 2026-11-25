import { type Component, type Focusable, fuzzyFilter } from "@notagent-lite/tui";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, rawKeyHint, titleRows } from "./dialog-kit.ts";
import { ScrollList, type ScrollListStats } from "./scroll-list.ts";
import { SearchField } from "./search-field.ts";

export interface ListSelectorOptions<T> {
	readonly title: string;
	/** A `muted` line under the title. */
	readonly subtitle?: string;
	readonly items: readonly T[];
	/** The row text of an item (plain; the selector colours it). */
	readonly label: (item: T) => string;
	/** Styled text after the label, such as a description or a state. */
	readonly detail?: (item: T) => string | undefined;
	/** Items marked `✓`, such as the current choice. */
	readonly isCurrent?: (item: T) => boolean;
	/** The item the cursor starts on; the first one otherwise. */
	readonly initial?: (item: T) => boolean;
	/** Adds a search line that filters by label. */
	readonly searchable?: boolean;
	readonly emptyText?: string;
	readonly maxVisible?: number;
	readonly onSelect: (item: T) => void;
	readonly onCancel: () => void;
	/** Called whenever the cursor moves to another item (live previews). */
	readonly onHighlight?: (item: T) => void;
}

const DEFAULT_MAX_VISIBLE = 10;

/**
 * A titled list to pick one item from: `→` on the cursor row, `✓` on current items, an optional detail per row and
 * an optional search line. The thinking-level, theme, login, trust and fork selectors are built on it.
 */
export class ListSelector<T> implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: ListSelectorOptions<T>;
	private readonly list: ScrollList<T>;
	private readonly search: SearchField | undefined;
	/** Item labels and the subtitle come from outside; they are neutralised where they enter the selector. */
	private readonly label: (item: T) => string;
	private readonly subtitle: string | undefined;

	constructor(ctx: DialogContext, options: ListSelectorOptions<T>) {
		this.ctx = ctx;
		this.options = options;
		this.label = (item) => sanitizeLine(options.label(item));
		this.subtitle = options.subtitle === undefined ? undefined : sanitizeLine(options.subtitle);
		this.list = new ScrollList((item, selected) => this.row(item, selected), options.maxVisible ?? DEFAULT_MAX_VISIBLE);
		this.list.setItems(options.items, options.initial);
		this.search = options.searchable ? new SearchField("Search:") : undefined;
	}

	get stats(): ScrollListStats {
		return this.list.stats;
	}

	get focused(): boolean {
		return this.search?.focused ?? false;
	}

	set focused(value: boolean) {
		if (this.search) this.search.focused = value;
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		const before = this.list.selectedItem();
		if (keys.matches(data, "tui.select.confirm")) {
			if (before !== undefined) this.options.onSelect(before);
			return;
		}
		if (keys.matches(data, "tui.select.cancel")) {
			this.options.onCancel();
			return;
		}
		if (!this.list.handleNavigation(this.ctx, data) && this.search?.handleInput(data)) {
			const query = this.search.query().trim();
			const items = this.options.items;
			this.list.setItems(query === "" ? items : fuzzyFilter([...items], query, this.label));
			this.list.select(0);
		}
		const after = this.list.selectedItem();
		if (after !== undefined && after !== before) this.options.onHighlight?.(after);
	}

	render(width: number): string[] {
		const subtitle = this.subtitle;
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, this.options.title, width),
			...(subtitle ? textRows(this.ctx.theme.fg("muted", subtitle), 1, width) : []),
			...(this.search ? this.search.render(this.ctx, width) : []),
			blankRow(width),
			...this.list.render(this.ctx, width, this.options.emptyText ?? "Nothing to choose from"),
			blankRow(width),
			...hintRows(
				[
					rawKeyHint(this.ctx, "↑↓", "navigate"),
					keyHint(this.ctx, "tui.select.confirm", "select"),
					keyHint(this.ctx, "tui.select.cancel", "cancel"),
				],
				width,
			),
		]);
	}

	invalidate(): void {
		// Nothing is cached: every render draws from the current state.
	}

	private row(item: T, selected: boolean): string {
		const { theme } = this.ctx;
		const label = this.label(item);
		const cursor = selected ? theme.fg("accent", "→ ") : "  ";
		const marker = this.options.isCurrent?.(item) ? theme.fg("accent", "✓ ") : "  ";
		const detail = this.options.detail?.(item);
		return ` ${cursor}${marker}${selected ? theme.fg("accent", label) : theme.fg("text", label)}${detail ? `  ${detail}` : ""}`;
	}
}
