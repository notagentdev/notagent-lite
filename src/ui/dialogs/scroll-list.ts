import { fitLine } from "../text/layout.ts";
import type { DialogContext } from "./dialog-kit.ts";

/** Counters for diagnostics and the tests that pin the rendering cost. */
export interface ScrollListStats {
	/** Rows rendered: never more than the window per render, whatever the list length. */
	itemRenders: number;
}

/** Renders one row of the list; `selected` marks the row under the cursor. */
export type RowRenderer<T> = (item: T, selected: boolean, width: number) => string;

/**
 * A list with a cursor that shows a bounded window around the selection, centred where possible, and a
 * `(n/total)` line when the list does not fit. Only the rows inside the window are rendered.
 */
export class ScrollList<T> {
	readonly stats: ScrollListStats = { itemRenders: 0 };
	private readonly renderRow: RowRenderer<T>;
	private readonly maxVisible: number;
	private items: readonly T[] = [];
	private selected = 0;

	constructor(renderRow: RowRenderer<T>, maxVisible: number) {
		this.renderRow = renderRow;
		this.maxVisible = Math.max(1, maxVisible);
	}

	/** Replaces the items; the cursor moves to the first item `select` accepts, or stays clamped in range. */
	setItems(items: readonly T[], select?: (item: T) => boolean): void {
		this.items = items;
		const found = select === undefined ? -1 : items.findIndex(select);
		this.selected = found >= 0 ? found : Math.min(this.selected, Math.max(0, items.length - 1));
	}

	getItems(): readonly T[] {
		return this.items;
	}

	selectedItem(): T | undefined {
		return this.items[this.selected];
	}

	selectedIndex(): number {
		return this.selected;
	}

	select(index: number): void {
		this.selected = Math.max(0, Math.min(index, this.items.length - 1));
	}

	/**
	 * Moves the cursor for the selection keys (`tui.select.up/down/pageUp/pageDown`); up and down wrap around.
	 * Returns whether the key was one of them.
	 */
	handleNavigation(ctx: DialogContext, data: string): boolean {
		const keys = ctx.keybindings;
		const count = this.items.length;
		if (keys.matches(data, "tui.select.up")) {
			if (count > 0) this.selected = this.selected === 0 ? count - 1 : this.selected - 1;
		} else if (keys.matches(data, "tui.select.down")) {
			if (count > 0) this.selected = this.selected === count - 1 ? 0 : this.selected + 1;
		} else if (keys.matches(data, "tui.select.pageUp")) {
			this.select(this.selected - this.maxVisible);
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.select(this.selected + this.maxVisible);
		} else {
			return false;
		}
		return true;
	}

	/** The window rows, then `  (n/total)` in `muted` when not everything fits, or `emptyText` for an empty list. */
	render(ctx: DialogContext, width: number, emptyText: string): string[] {
		if (this.items.length === 0) return [fitLine(ctx.theme.fg("muted", `  ${emptyText}`), width)];
		const rows = this.renderWindow(width);
		if (rows.length < this.items.length) {
			rows.push(fitLine(ctx.theme.fg("muted", `  (${this.selected + 1}/${this.items.length})`), width));
		}
		return rows;
	}

	/** Only the rows inside the window. */
	renderWindow(width: number): string[] {
		const start = Math.max(
			0,
			Math.min(this.selected - Math.floor(this.maxVisible / 2), this.items.length - this.maxVisible),
		);
		const end = Math.min(start + this.maxVisible, this.items.length);
		const rows: string[] = [];
		for (let index = start; index < end; index++) {
			const item = this.items[index];
			if (item === undefined) continue;
			this.stats.itemRenders++;
			rows.push(fitLine(this.renderRow(item, index === this.selected, width), width));
		}
		return rows;
	}
}
