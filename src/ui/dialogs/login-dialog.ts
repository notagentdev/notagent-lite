import { type Component, type Focusable, hyperlink, Input } from "@better-pi/tui";
import { blankRow, indentLines, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, titleRows } from "./dialog-kit.ts";

export interface LoginDialogOptions {
	readonly providerName: string;
	/** Whether the terminal supports OSC 8 links, which make the authorization URL clickable. */
	readonly hyperlinks: boolean;
	/** The user cancelled; the dialog's signal is aborted at the same time. */
	readonly onCancel: () => void;
}

interface PendingInput {
	readonly input: Input;
	readonly resolve: (value: string) => void;
	readonly reject: (error: Error) => void;
}

/**
 * The login flow of a provider: the authorization URL (or a device code), a code input when the flow needs one,
 * progress and errors. Cancelling aborts {@link signal} and rejects a pending input.
 */
export class LoginDialog implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: LoginDialogOptions;
	private readonly abortController = new AbortController();
	private readonly content: string[] = [];
	private prompt: PendingInput | undefined;

	constructor(ctx: DialogContext, options: LoginDialogOptions) {
		this.ctx = ctx;
		this.options = options;
	}

	/** Aborted when the user cancels; pass it to the login flow. */
	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	get focused(): boolean {
		return this.prompt?.input.focused ?? false;
	}

	set focused(value: boolean) {
		if (this.prompt) this.prompt.input.focused = value;
	}

	/** Shows the URL to open in a browser, with optional instructions. */
	showAuth(url: string, instructions?: string): void {
		const { theme } = this.ctx;
		const shown = sanitizeLine(url);
		this.content.push(theme.fg("text", "Open this URL in your browser:"));
		this.content.push(theme.fg("accent", this.options.hyperlinks ? hyperlink(shown, shown) : shown));
		if (instructions) this.content.push(theme.fg("warning", sanitizeText(instructions)));
	}

	/** Shows a device-code flow: the verification URL and the code to enter there. */
	showDeviceCode(verificationUrl: string, userCode: string): void {
		this.showAuth(verificationUrl);
		this.content.push(this.ctx.theme.fg("warning", `Enter code: ${sanitizeLine(userCode)}`));
	}

	showProgress(message: string): void {
		this.content.push(this.ctx.theme.fg("dim", sanitizeText(message)));
	}

	showError(message: string): void {
		this.content.push(this.ctx.theme.fg("error", sanitizeText(message)));
	}

	/** Asks for text (an authorization code, a key); rejects when the user cancels. */
	requestInput(message: string, placeholder?: string): Promise<string> {
		this.content.push(this.ctx.theme.fg("text", sanitizeText(message)));
		return new Promise((resolve, reject) => {
			const input = new Input({
				placeholder: placeholder ? sanitizeLine(placeholder) : undefined,
				placeholderStyle: (text) => this.ctx.theme.fg("dim", text),
			});
			input.focused = true;
			this.prompt = { input, resolve, reject };
		});
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		if (keys.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		const prompt = this.prompt;
		if (prompt === undefined) return;
		if (keys.matches(data, "tui.select.confirm")) {
			this.prompt = undefined;
			const value = prompt.input.getValue().trim();
			this.content.push(this.ctx.theme.fg("dim", "✓ submitted"));
			prompt.resolve(value);
		} else {
			prompt.input.handleInput(data);
		}
	}

	render(width: number): string[] {
		const body = this.content.flatMap((text) => textRows(text, 1, width));
		const input = this.prompt ? indentLines(this.prompt.input.render(Math.max(1, width - 2)), 1, width) : [];
		const hints = this.prompt
			? [keyHint(this.ctx, "tui.select.confirm", "submit"), keyHint(this.ctx, "tui.select.cancel", "cancel")]
			: [keyHint(this.ctx, "tui.select.cancel", "cancel")];
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, `Log in to ${sanitizeLine(this.options.providerName)}`, width),
			blankRow(width),
			...body,
			...input,
			blankRow(width),
			...hintRows(hints, width),
		]);
	}

	invalidate(): void {
		this.prompt?.input.invalidate();
	}

	private cancel(): void {
		const prompt = this.prompt;
		this.prompt = undefined;
		this.abortController.abort();
		prompt?.reject(new Error("Login cancelled"));
		this.options.onCancel();
	}
}
