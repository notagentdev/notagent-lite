import type { Component } from "@notagent-lite/tui";
import type { AnimationDemand } from "../status/scheduler.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, rawKeyHint, titleRows } from "./dialog-kit.ts";
import { DialogOutcome, type DialogOutcomeOptions } from "./dialog-outcome.ts";
import { ScrollList } from "./scroll-list.ts";

export interface SelectDialogOptions extends DialogOutcomeOptions {
	readonly title: string;
	readonly options: readonly string[];
	readonly optionDescriptions?: ReadonlyMap<string, string>;
	readonly description?: string;
	/** The chosen option, or undefined when dismissed, aborted or timed out. */
	readonly onDone: (value: string | undefined) => void;
	/** The expand key toggles tool output behind the dialog. */
	readonly onToggleToolsExpanded?: () => void;
	readonly maxVisible?: number;
}

const DEFAULT_MAX_VISIBLE = 10;

/** An option as given and as shown. */
interface ChoiceRow {
	readonly value: string;
	readonly label: string;
}

/** An extension's `select`: a title, an optional description and a list of options; the countdown sits in the title. */
export class SelectDialog implements Component {
	private readonly ctx: DialogContext;
	private readonly options: SelectDialogOptions;
	private readonly title: string;
	private readonly description: string | undefined;
	private readonly outcome: DialogOutcome<string>;
	private readonly list: ScrollList<ChoiceRow>;

	constructor(ctx: DialogContext, options: SelectDialogOptions) {
		this.ctx = ctx;
		this.options = options;
		// The extension's text is neutralised once, on entry; the chosen option is returned as given.
		this.title = sanitizeLine(options.title);
		this.description = options.description === undefined ? undefined : sanitizeText(options.description);
		this.outcome = new DialogOutcome(options.onDone, options);
		this.list = new ScrollList((row, selected) => this.row(row, selected), options.maxVisible ?? DEFAULT_MAX_VISIBLE);
		this.list.setItems(options.options.map((value) => ({ value, label: sanitizeLine(value) })));
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		if (keys.matches(data, "app.tools.expand")) this.options.onToggleToolsExpanded?.();
		else if (keys.matches(data, "tui.select.confirm")) this.outcome.finish(this.list.selectedItem()?.value);
		else if (keys.matches(data, "tui.select.cancel")) this.outcome.finish(undefined);
		else this.list.handleNavigation(this.ctx, data);
	}

	/** Dismisses the dialog once its timeout has passed; the host calls it on scheduler frames. */
	checkExpiry(): void {
		this.outcome.checkExpiry();
	}

	animationDemand(): AnimationDemand {
		return this.outcome.animationDemand();
	}

	render(width: number): string[] {
		const { theme } = this.ctx;
		const seconds = this.outcome.remainingSeconds();
		const title = this.title + (seconds === undefined ? "" : ` (${seconds}s)`);
		const description = this.description;
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, title, width),
			...(description ? [blankRow(width), ...textRows(theme.fg("text", description), 1, width)] : []),
			blankRow(width),
			...this.list.render(this.ctx, width, "No options"),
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

	private row(option: ChoiceRow, selected: boolean): string {
		const { theme } = this.ctx;
		const description = this.options.optionDescriptions?.get(option.value);
		const text = description ? `${option.label} · ${sanitizeLine(description)}` : option.label;
		return selected ? ` ${theme.fg("accent", "→ ")}${theme.fg("accent", text)}` : `   ${theme.fg("text", text)}`;
	}
}

export interface ConfirmDialogOptions extends DialogOutcomeOptions {
	readonly title: string;
	readonly message: string;
	/** True for yes; false for no, a dismissal, an abort or a timeout. */
	readonly onDone: (confirmed: boolean) => void;
}

/** An extension's `confirm`: a Yes / No choice under the message. */
export function createConfirmDialog(ctx: DialogContext, options: ConfirmDialogOptions): SelectDialog {
	return new SelectDialog(ctx, {
		title: options.title,
		description: options.message,
		options: ["Yes", "No"],
		signal: options.signal,
		timeout: options.timeout,
		onDone: (value) => options.onDone(value === "Yes"),
	});
}
