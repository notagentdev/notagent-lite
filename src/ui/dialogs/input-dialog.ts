import { type Component, type Focusable, Input } from "@notagent-lite/tui";
import type { AnimationDemand } from "../status/scheduler.ts";
import { blankRow, indentLines, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, titleRows } from "./dialog-kit.ts";
import { DialogOutcome, type DialogOutcomeOptions } from "./dialog-outcome.ts";

export interface InputDialogOptions extends DialogOutcomeOptions {
	readonly title: string;
	readonly placeholder?: string;
	readonly description?: string;
	readonly initialValue?: string;
	/** The entered text, or undefined when dismissed, aborted or timed out. */
	readonly onDone: (value: string | undefined) => void;
}

/** An extension's `input`: a single-line text field with an optional placeholder (`dim`). */
export class InputDialog implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly title: string;
	private readonly description: string | undefined;
	private readonly outcome: DialogOutcome<string>;
	private readonly input: Input;

	constructor(ctx: DialogContext, options: InputDialogOptions) {
		this.ctx = ctx;
		// The extension's text is neutralised once, on entry, including the value that becomes editable text.
		this.title = sanitizeLine(options.title);
		this.description = options.description === undefined ? undefined : sanitizeText(options.description);
		this.outcome = new DialogOutcome(options.onDone, options);
		this.input = new Input({
			placeholder: options.placeholder ? sanitizeLine(options.placeholder) : undefined,
			placeholderStyle: (text) => ctx.theme.fg("dim", text),
		});
		if (options.initialValue) this.input.setValue(sanitizeLine(options.initialValue));
	}

	get focused(): boolean {
		return this.input.focused;
	}

	set focused(value: boolean) {
		this.input.focused = value;
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		if (keys.matches(data, "tui.select.confirm")) this.outcome.finish(this.input.getValue());
		else if (keys.matches(data, "tui.select.cancel")) this.outcome.finish(undefined);
		else this.input.handleInput(data);
	}

	checkExpiry(): void {
		this.outcome.checkExpiry();
	}

	animationDemand(): AnimationDemand {
		return this.outcome.animationDemand();
	}

	render(width: number): string[] {
		const seconds = this.outcome.remainingSeconds();
		const title = this.title + (seconds === undefined ? "" : ` (${seconds}s)`);
		const description = this.description;
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, title, width),
			...(description ? [blankRow(width), ...textRows(this.ctx.theme.fg("text", description), 1, width)] : []),
			blankRow(width),
			...indentLines(this.input.render(Math.max(1, width - 2)), 1, width),
			blankRow(width),
			...hintRows(
				[keyHint(this.ctx, "tui.select.confirm", "submit"), keyHint(this.ctx, "tui.select.cancel", "cancel")],
				width,
			),
		]);
	}

	invalidate(): void {
		this.input.invalidate();
	}
}
