import type { Component, Focusable } from "@notagent-lite/tui";
import type { SessionTreeNode } from "../../session/index.ts";
import { blankRow, fitLine, textRows } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, titleRows, typedText } from "./dialog-kit.ts";
import { ScrollList, type ScrollListStats } from "./scroll-list.ts";
import {
	collectToolCalls,
	describeEntry,
	layoutTree,
	TREE_FILTERS,
	type TreeFilter,
	type TreeRow,
} from "./tree-model.ts";

export interface TreeSelectorOptions {
	readonly roots: readonly SessionTreeNode[];
	readonly currentLeafId: string | null;
	/** The entry the cursor starts on; the current leaf otherwise. */
	readonly initialSelectedId?: string;
	readonly initialFilter?: TreeFilter;
	readonly homeDir?: string;
	readonly maxVisible?: number;
	readonly onSelect: (entryId: string) => void;
	readonly onCancel: () => void;
	/** Starts editing the label of an entry; absent hides the action. */
	readonly onEditLabel?: (entryId: string, currentLabel: string | undefined) => void;
}

const DEFAULT_MAX_VISIBLE = 15;

const FILTER_LABELS: Readonly<Record<TreeFilter, string>> = {
	default: "",
	"no-tools": " [no-tools]",
	"user-only": " [user]",
	"labeled-only": " [labeled]",
	all: " [all]",
};

/**
 * The session tree for navigation: branches folded and unfolded per entry, filter modes, type-to-search, labels
 * (with optional timestamps), the active path marked `•` and the current leaf selected at the start.
 */
export class TreeSelector implements Component, Focusable {
	focused = false;
	private readonly ctx: DialogContext;
	private readonly options: TreeSelectorOptions;
	private readonly list: ScrollList<TreeRow>;
	private readonly folded = new Set<string>();
	private readonly toolCalls: ReturnType<typeof collectToolCalls>;
	private readonly maxVisible: number;
	private filter: TreeFilter;
	private query = "";
	/** The last selected entry outside a search, for when a search or filter shows nothing. */
	private origin: string | undefined;
	private showLabelTimestamps = false;

	constructor(ctx: DialogContext, options: TreeSelectorOptions) {
		this.ctx = ctx;
		this.options = options;
		this.filter = options.initialFilter ?? "default";
		this.maxVisible = options.maxVisible ?? DEFAULT_MAX_VISIBLE;
		this.toolCalls = collectToolCalls(options.roots);
		this.list = new ScrollList((row, selected) => this.renderRow(row, selected), this.maxVisible);
		this.origin = options.initialSelectedId ?? options.currentLeafId ?? undefined;
		this.relayout(this.origin);
	}

	get stats(): ScrollListStats {
		return this.list.stats;
	}

	/** Shows a changed label after the host saved it (on the tree node the host passed in). */
	setLabel(entryId: string, label: string | undefined, timestamp: string | undefined): void {
		const node = findNode(this.options.roots, entryId);
		if (node === undefined) return;
		node.label = label;
		node.labelTimestamp = label === undefined ? undefined : timestamp;
		this.relayout(entryId);
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		const selected = this.list.selectedItem();
		if (keys.matches(data, "tui.select.confirm")) {
			if (selected) this.options.onSelect(selected.node.entry.id);
		} else if (keys.matches(data, "tui.select.cancel")) {
			if (this.query === "") this.options.onCancel();
			else this.setQuery("");
		} else if (keys.matches(data, "app.tree.foldOrUp")) {
			this.foldOrUp(selected);
		} else if (keys.matches(data, "app.tree.unfoldOrDown")) {
			this.unfoldOrDown(selected);
		} else if (keys.matches(data, "tui.editor.cursorLeft")) {
			this.list.select(this.list.selectedIndex() - this.maxVisible);
		} else if (keys.matches(data, "tui.editor.cursorRight")) {
			this.list.select(this.list.selectedIndex() + this.maxVisible);
		} else if (keys.matches(data, "app.tree.editLabel") && this.options.onEditLabel) {
			if (selected) this.options.onEditLabel(selected.node.entry.id, selected.node.label);
		} else if (keys.matches(data, "app.tree.toggleLabelTimestamp")) {
			this.showLabelTimestamps = !this.showLabelTimestamps;
		} else if (keys.matches(data, "tui.editor.deleteCharBackward")) {
			if (this.query !== "") this.setQuery(withoutLastCharacter(this.query));
		} else if (!this.handleFilterKey(data) && !this.list.handleNavigation(this.ctx, data)) {
			const text = typedText(data);
			if (text !== undefined) this.setQuery(this.query + text);
		}
	}

	render(width: number): string[] {
		const { theme } = this.ctx;
		const search = `  ${theme.fg("muted", "Type to search:")} ${theme.fg("accent", sanitizeLine(this.query))}`;
		const count = this.list.getItems().length;
		const status = `  (${count === 0 ? 0 : this.list.selectedIndex() + 1}/${count})${FILTER_LABELS[this.filter]}${this.showLabelTimestamps ? " [+label time]" : ""}`;
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, "Session tree", width),
			fitLine(search, width),
			blankRow(width),
			...this.listRows(width),
			fitLine(theme.fg("muted", status), width),
			blankRow(width),
			...hintRows(
				[
					keyHint(this.ctx, "tui.select.confirm", "go to"),
					keyHint(this.ctx, "app.tree.foldOrUp", "fold"),
					keyHint(this.ctx, "app.tree.unfoldOrDown", "unfold"),
					keyHint(this.ctx, "app.tree.filter.cycleForward", "filter"),
					...(this.options.onEditLabel ? [keyHint(this.ctx, "app.tree.editLabel", "label")] : []),
					keyHint(this.ctx, "tui.select.cancel", "cancel"),
				],
				width,
			),
		]);
	}

	invalidate(): void {
		// Nothing is cached beyond the laid-out rows, which do not depend on the width or theme.
	}

	private listRows(width: number): string[] {
		if (this.list.getItems().length === 0) return textRows(this.ctx.theme.fg("muted", "No entries found"), 2, width);
		// The status line below shows the position together with the filter.
		return this.list.renderWindow(width);
	}

	private handleFilterKey(data: string): boolean {
		const keys = this.ctx.keybindings;
		const toggle = (filter: TreeFilter) => (this.filter === filter ? "default" : filter);
		const step = (delta: number) =>
			TREE_FILTERS[(TREE_FILTERS.indexOf(this.filter) + delta + TREE_FILTERS.length) % TREE_FILTERS.length] ??
			"default";
		let next: TreeFilter;
		if (keys.matches(data, "app.tree.filter.default")) next = "default";
		else if (keys.matches(data, "app.tree.filter.noTools")) next = toggle("no-tools");
		else if (keys.matches(data, "app.tree.filter.userOnly")) next = toggle("user-only");
		else if (keys.matches(data, "app.tree.filter.labeledOnly")) next = toggle("labeled-only");
		else if (keys.matches(data, "app.tree.filter.all")) next = toggle("all");
		else if (keys.matches(data, "app.tree.filter.cycleForward")) next = step(1);
		else if (keys.matches(data, "app.tree.filter.cycleBackward")) next = step(-1);
		else return false;
		const selected = this.selectedEntry();
		this.filter = next;
		this.folded.clear();
		this.relayout(selected);
		return true;
	}

	private setQuery(query: string): void {
		const selected = this.selectedEntry();
		this.query = query;
		this.folded.clear();
		this.relayout(selected);
	}

	private selectedEntry(): string | undefined {
		const selected = this.list.selectedItem()?.node.entry.id;
		if (this.query === "") this.origin = selected ?? this.origin;
		return selected ?? this.origin;
	}

	private foldOrUp(selected: TreeRow | undefined): void {
		if (selected?.foldable && !selected.folded) {
			this.folded.add(selected.node.entry.id);
			this.relayout(selected.node.entry.id);
			return;
		}
		// Up to the start of the enclosing branch: the nearest row above with a connector, or the first row.
		const rows = this.list.getItems();
		let index = this.list.selectedIndex() - 1;
		while (index > 0 && rows[index]?.hasConnector !== true) index--;
		this.list.select(Math.max(0, index));
	}

	private unfoldOrDown(selected: TreeRow | undefined): void {
		if (selected?.folded) {
			this.folded.delete(selected.node.entry.id);
			this.relayout(selected.node.entry.id);
			return;
		}
		// Down to the next branch start, or the last row.
		const rows = this.list.getItems();
		let index = this.list.selectedIndex() + 1;
		while (index < rows.length - 1 && rows[index]?.hasConnector !== true) index++;
		this.list.select(index);
	}

	/** Lays the tree out again and keeps the cursor on `selectId`, or on its nearest visible ancestor. */
	private relayout(selectId: string | undefined): void {
		const rows = layoutTree({
			roots: this.options.roots,
			currentLeafId: this.options.currentLeafId,
			filter: this.filter,
			query: this.query,
			folded: this.folded,
			homeDir: this.options.homeDir,
		});
		const visible = new Set(rows.map((row) => row.node.entry.id));
		const target = nearestVisibleAncestor(this.options.roots, selectId, visible);
		this.list.setItems(rows, (row) => row.node.entry.id === target);
	}

	private renderRow(row: TreeRow, selected: boolean): string {
		const { theme } = this.ctx;
		const node = row.node;
		const text = describeEntry(node.entry, this.toolCalls, this.options.homeDir);
		const foldMark = row.folded && !row.hasConnector ? theme.fg("accent", "⊞ ") : "";
		const pathMark = row.onActivePath ? theme.fg("accent", "• ") : "";
		const label = node.label ? theme.fg("warning", `[${sanitizeLine(node.label)}] `) : "";
		const time =
			this.showLabelTimestamps && node.label && node.labelTimestamp
				? theme.fg("muted", `${node.labelTimestamp.slice(5, 16).replace("T", " ")} `)
				: "";
		const role = text.role ? theme.fg(text.role.color, text.role.text) : "";
		const body = text.bodyColor ? theme.fg(text.bodyColor, text.body) : text.body;
		const content = selected ? theme.bold(role + body) : role + body;
		const cursor = selected ? theme.fg("accent", "› ") : "  ";
		const line = `${cursor}${theme.fg("dim", row.prefix)}${foldMark}${pathMark}${label}${time}${content}`;
		return selected ? theme.bg("selectedBg", line) : line;
	}
}

function withoutLastCharacter(text: string): string {
	const last = [...new Intl.Segmenter().segment(text)].at(-1);
	return text.slice(0, last?.index);
}

/** `id` when it is visible, else its closest visible ancestor (undefined when none is). */
function nearestVisibleAncestor(
	roots: readonly SessionTreeNode[],
	id: string | undefined,
	visible: ReadonlySet<string>,
): string | undefined {
	if (id === undefined) return undefined;
	const parents = new Map<string, string | null>();
	const stack = [...roots];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		parents.set(node.entry.id, node.entry.parentId);
		stack.push(...node.children);
	}
	for (let current: string | null = id; current !== null; current = parents.get(current) ?? null) {
		if (visible.has(current)) return current;
	}
	return undefined;
}

function findNode(roots: readonly SessionTreeNode[], id: string): SessionTreeNode | undefined {
	const stack = [...roots];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.entry.id === id) return node;
		stack.push(...node.children);
	}
	return undefined;
}
