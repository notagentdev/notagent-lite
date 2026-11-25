import { type Component, type Focusable, fuzzyFilter } from "@notagent-lite/tui";
import { formatTokenCount } from "../text/format.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, rawKeyHint, titleRows } from "./dialog-kit.ts";
import { ScrollList, type ScrollListStats } from "./scroll-list.ts";
import { SearchField } from "./search-field.ts";

/** A model as the selector lists it. */
export interface ModelOption {
	readonly provider: string;
	readonly id: string;
	readonly name?: string;
	/** Context window in tokens; 0 when unknown. */
	readonly contextWindow: number;
	/** Whether the model supports thinking levels. */
	readonly reasoning: boolean;
}

export interface ModelSelectorOptions {
	readonly models: readonly ModelOption[];
	/** The models of the `--models` scope; when there are any, the tab key switches between them and all models. */
	readonly scopedModels?: readonly ModelOption[];
	readonly current?: { readonly provider: string; readonly id: string };
	readonly initialQuery?: string;
	readonly maxVisible?: number;
	readonly onSelect: (model: ModelOption) => void;
	readonly onCancel: () => void;
	/** Saves the highlighted model as the default (the models-save key); absent hides the action. */
	readonly onSaveDefault?: (model: ModelOption) => void;
}

type Scope = "all" | "scoped";

const DEFAULT_MAX_VISIBLE = 10;

/**
 * The model selector: fuzzy search over provider, id and name, the current model marked `✓`, context window and
 * thinking support on every row, and a switch between all models and the scoped ones.
 */
export class ModelSelector implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: ModelSelectorOptions;
	private readonly search: SearchField;
	private readonly list: ScrollList<ModelRow>;
	private readonly all: readonly ModelRow[];
	private readonly scoped: readonly ModelRow[];
	private scope: Scope = "all";

	constructor(ctx: DialogContext, options: ModelSelectorOptions) {
		this.ctx = ctx;
		this.options = options;
		this.all = options.models.map(modelRow);
		this.scoped = (options.scopedModels ?? []).map(modelRow);
		this.search = new SearchField("Search:", options.initialQuery);
		this.list = new ScrollList(
			(model, selected) => this.row(model, selected),
			options.maxVisible ?? DEFAULT_MAX_VISIBLE,
		);
		this.applyFilter(true);
	}

	/** Counters of the list; rows rendered per frame are bounded by the window. */
	get stats(): ScrollListStats {
		return this.list.stats;
	}

	get focused(): boolean {
		return this.search.focused;
	}

	set focused(value: boolean) {
		this.search.focused = value;
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		const selected = this.list.selectedItem();
		if (keys.matches(data, "tui.input.tab") && this.hasScope()) {
			this.scope = this.scope === "all" ? "scoped" : "all";
			this.applyFilter(false);
		} else if (keys.matches(data, "tui.select.confirm")) {
			if (selected) this.options.onSelect(selected.model);
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.options.onCancel();
		} else if (keys.matches(data, "app.models.save") && this.options.onSaveDefault) {
			if (selected) this.options.onSaveDefault(selected.model);
		} else if (!this.list.handleNavigation(this.ctx, data) && this.search.handleInput(data)) {
			this.applyFilter(false);
		}
	}

	render(width: number): string[] {
		const { theme } = this.ctx;
		const hints = [
			rawKeyHint(this.ctx, "↑↓", "navigate"),
			keyHint(this.ctx, "tui.select.confirm", "select"),
			keyHint(this.ctx, "tui.select.cancel", "cancel"),
			...(this.hasScope() ? [keyHint(this.ctx, "tui.input.tab", "scope")] : []),
			...(this.options.onSaveDefault ? [keyHint(this.ctx, "app.models.save", "set default")] : []),
		];
		const scopeLine = this.hasScope()
			? textRows(
					`${theme.fg("muted", "Scope: ")}${theme.fg(this.scope === "all" ? "accent" : "muted", "all")}${theme.fg("muted", " | ")}${theme.fg(this.scope === "scoped" ? "accent" : "muted", "scoped")}`,
					1,
					width,
				)
			: [];
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, "Select model", width),
			...scopeLine,
			...this.search.render(this.ctx, width),
			blankRow(width),
			...this.list.render(
				this.ctx,
				width,
				this.all.length === 0 && this.scoped.length === 0
					? "No models available. Use /login to add provider credentials."
					: "No matching models",
			),
			blankRow(width),
			...hintRows(hints, width),
		]);
	}

	invalidate(): void {
		// Nothing is cached beyond the filtered list, which does not depend on the width or theme.
	}

	private hasScope(): boolean {
		return this.scoped.length > 0;
	}

	private applyFilter(selectCurrent: boolean): void {
		const source = this.scope === "scoped" ? this.scoped : this.all;
		const query = this.search.query().trim();
		const rows = query === "" ? source : fuzzyFilter([...source], query, (row) => row.searchText);
		const current = this.options.current;
		this.list.setItems(rows, selectCurrent && current ? (row) => isModel(row.model, current) : undefined);
		if (!selectCurrent) this.list.select(0);
	}

	private row(row: ModelRow, selected: boolean): string {
		const { theme } = this.ctx;
		const { model, id } = row;
		const current = this.options.current;
		const cursor = selected ? theme.fg("accent", "→ ") : "  ";
		const marker = current && isModel(model, current) ? theme.fg("accent", "✓ ") : "  ";
		const name = row.name && row.name !== id ? theme.fg("muted", ` (${row.name})`) : "";
		const details = [
			model.contextWindow > 0 ? `${formatTokenCount(model.contextWindow)} ctx` : undefined,
			model.reasoning ? "thinking" : undefined,
		].filter((part) => part !== undefined);
		const detailText = details.length > 0 ? theme.fg("dim", ` · ${details.join(" · ")}`) : "";
		return ` ${cursor}${marker}${selected ? theme.fg("accent", id) : id}${name} ${theme.fg("muted", `[${row.provider}]`)}${detailText}`;
	}
}

/** A model with its texts neutralised once, where it enters the selector. */
interface ModelRow {
	readonly model: ModelOption;
	readonly provider: string;
	readonly id: string;
	readonly name: string | undefined;
	readonly searchText: string;
}

function modelRow(model: ModelOption): ModelRow {
	const provider = sanitizeLine(model.provider);
	const id = sanitizeLine(model.id);
	const name = model.name === undefined ? undefined : sanitizeLine(model.name);
	return { model, provider, id, name, searchText: `${provider}/${id} ${name ?? ""}` };
}

function isModel(model: ModelOption, reference: { readonly provider: string; readonly id: string }): boolean {
	return model.provider === reference.provider && model.id === reference.id;
}
