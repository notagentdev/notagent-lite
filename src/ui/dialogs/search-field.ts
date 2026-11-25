import { Input, visibleWidth } from "@notagent-lite/tui";
import { indentLines } from "../text/layout.ts";
import type { DialogContext } from "./dialog-kit.ts";

/**
 * The search line of a selector: the renderer's single-line `Input` behind a `muted` label. It reports whether a key
 * changed the query, so the selector filters only when it has to.
 */
export class SearchField {
	private readonly input = new Input({ prompt: "" });
	private readonly label: string;

	constructor(label: string, initialQuery = "") {
		this.label = label;
		if (initialQuery) this.input.setValue(initialQuery);
	}

	get focused(): boolean {
		return this.input.focused;
	}

	set focused(value: boolean) {
		this.input.focused = value;
	}

	query(): string {
		return this.input.getValue();
	}

	setQuery(query: string): void {
		this.input.setValue(query);
	}

	/** Edits the query with the key; true when the query changed. */
	handleInput(data: string): boolean {
		const before = this.input.getValue();
		this.input.handleInput(data);
		return this.input.getValue() !== before;
	}

	render(ctx: DialogContext, width: number): string[] {
		const label = ctx.theme.fg("muted", this.label);
		const labelWidth = visibleWidth(this.label) + 1;
		const field = this.input.render(Math.max(1, width - 1 - labelWidth))[0] ?? "";
		return indentLines([`${label} ${field}`], 1, width);
	}
}
