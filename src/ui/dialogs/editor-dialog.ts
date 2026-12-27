import { type Component, Editor, type Focusable, type TUI } from "@notagent-lite/tui";
import type { AnimationDemand } from "../status/scheduler.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { getEditorTheme } from "../theme/component-themes.ts";
import { type DialogContext, framedRows, hintRows, keyHint, titleRows } from "./dialog-kit.ts";
import { DialogOutcome, type DialogOutcomeOptions } from "./dialog-outcome.ts";

/** The result of editing the text in the user's external editor. */
export type ExternalEditResult =
	| { readonly kind: "complete"; readonly text: string }
	| { readonly kind: "unchanged" }
	| { readonly kind: "failed"; readonly message: string };

export interface EditorDialogOptions extends DialogOutcomeOptions {
	readonly title: string;
	readonly description?: string;
	readonly prefill?: string;
	/** The submitted text, or undefined when dismissed, aborted or timed out. */
	readonly onDone: (value: string | undefined) => void;
	/** Opens the text in the external editor (the host suspends the terminal); absent when there is none. */
	readonly openExternalEditor?: (text: string) => Promise<ExternalEditResult>;
}

/**
 * An extension's `editor`: a multi-line field with prefill. Enter submits, the new-line key inserts a line break,
 * the external-editor key hands the text to the user's editor and takes the result back.
 */
export class EditorDialog implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: EditorDialogOptions;
	private readonly title: string;
	private readonly description: string | undefined;
	private readonly outcome: DialogOutcome<string>;
	private readonly editor: Editor;
	private readonly tui: TUI;
	private externalStatus = "";

	constructor(tui: TUI, ctx: DialogContext, options: EditorDialogOptions) {
		this.tui = tui;
		this.ctx = ctx;
		this.options = options;
		// The extension's text is neutralised once, on entry, including the prefill that becomes the draft.
		this.title = sanitizeLine(options.title);
		this.description = options.description === undefined ? undefined : sanitizeText(options.description);
		this.outcome = new DialogOutcome(options.onDone, options);
		this.editor = new Editor(tui, getEditorTheme(ctx.theme), { paddingX: 1 });
		if (options.prefill) this.editor.setText(sanitizeText(options.prefill));
		this.editor.onSubmit = (text) => this.outcome.finish(text);
	}

	get focused(): boolean {
		return this.editor.focused;
	}

	set focused(value: boolean) {
		this.editor.focused = value;
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		if (keys.matches(data, "tui.select.cancel")) this.outcome.finish(undefined);
		else if (keys.matches(data, "app.editor.external") && this.options.openExternalEditor) {
			void this.editExternally(this.options.openExternalEditor);
		} else this.editor.handleInput(data);
	}

	/** The current text with the content of pastes, as an external edit or the host may need it. */
	getText(): string {
		return this.editor.getExpandedText();
	}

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
		const hints = [
			keyHint(this.ctx, "tui.select.confirm", "submit"),
			keyHint(this.ctx, "tui.input.newLine", "newline"),
			keyHint(this.ctx, "tui.select.cancel", "cancel"),
			...(this.options.openExternalEditor ? [keyHint(this.ctx, "app.editor.external", "external editor")] : []),
		];
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, title, width),
			...(description ? [blankRow(width), ...textRows(theme.fg("text", description), 1, width)] : []),
			blankRow(width),
			...this.editor.render(width),
			...textRows(theme.fg("warning", this.externalStatus), 1, width),
			blankRow(width),
			...hintRows(hints, width),
		]);
	}

	invalidate(): void {
		this.editor.invalidate();
	}

	private async editExternally(open: (text: string) => Promise<ExternalEditResult>): Promise<void> {
		const result = await open(this.getText()).catch(
			(error: unknown): ExternalEditResult => ({
				kind: "failed",
				message: `External editor failed: ${error instanceof Error ? error.message : String(error)}`,
			}),
		);
		this.externalStatus = result.kind === "failed" ? sanitizeLine(result.message) : "";
		if (result.kind === "complete") this.editor.setText(sanitizeText(result.text));
		this.tui.requestRender();
	}
}
