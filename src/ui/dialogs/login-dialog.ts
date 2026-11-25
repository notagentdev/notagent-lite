import { type Component, type Focusable, hyperlink, Input, matchesKey } from "@notagent-lite/tui";
import { blankRow, indentLines, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, rawKeyHint, titleRows } from "./dialog-kit.ts";

export interface LoginDialogOptions {
	readonly providerName: string;
	readonly hyperlinks: boolean;
	readonly onCancel?: () => void;
	readonly onDismiss?: () => void;
	readonly openBrowser?: (url: string) => Promise<boolean>;
	readonly copyText?: (text: string) => Promise<void>;
	readonly onChange?: () => void;
}

interface LoginInputOptions {
	readonly placeholder?: string;
	readonly hint?: string;
	readonly secret?: boolean;
	readonly signal?: AbortSignal;
}

interface PendingInput {
	readonly input: Input;
	readonly message: string;
	readonly options: LoginInputOptions;
	readonly finish: (result: { value: string } | { error: unknown }) => void;
}

const openKey = "ctrl+o";
const copyUrlKey = "ctrl+y";
const copyCodeKey = "ctrl+d";

export class LoginDialog implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: LoginDialogOptions;
	private readonly abortController = new AbortController();
	private readonly content: string[] = [];
	private prompt?: PendingInput;
	private authorization?: { url: string; instructions?: string; code?: string };
	private browserAttempt = 0;
	private browserStatus?: string;
	private clipboardStatus?: string;
	private failed = false;
	private hasFocus = false;

	constructor(ctx: DialogContext, options: LoginDialogOptions) {
		this.ctx = ctx;
		this.options = options;
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.prompt) this.prompt.input.focused = value;
	}

	showAuth(url: string, instructions?: string): void {
		this.authorization = { url, instructions };
		this.showAuthorization();
	}

	showDeviceCode(url: string, code: string): void {
		this.authorization = { url, code };
		this.showAuthorization();
	}

	showProgress(message: string): void {
		this.content.push(this.ctx.theme.fg("dim", sanitizeText(message)));
		this.options.onChange?.();
	}

	showError(message: string): void {
		this.failed = true;
		this.content.push(this.ctx.theme.fg("error", sanitizeText(message)));
		this.options.onChange?.();
	}

	async requestInput(message: string, options: LoginInputOptions = {}): Promise<string> {
		const signal = options.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal;
		signal.throwIfAborted();
		const result = Promise.withResolvers<string>();
		const input = new Input({
			placeholder: options.placeholder ? sanitizeLine(options.placeholder) : undefined,
			placeholderStyle: (text) => this.ctx.theme.fg("dim", text),
		});
		input.focused = this.hasFocus;
		const onAbort = () => finish({ error: signal.reason });
		const finish: PendingInput["finish"] = (outcome) => {
			signal.removeEventListener("abort", onAbort);
			this.prompt = undefined;
			if ("error" in outcome) result.reject(outcome.error);
			else result.resolve(outcome.value);
			this.options.onChange?.();
		};
		this.prompt = { input, message, options, finish };
		signal.addEventListener("abort", onAbort, { once: true });
		this.options.onChange?.();
		return result.promise;
	}

	handleInput(data: string): void {
		if (this.failed) {
			this.options.onDismiss?.();
			return;
		}
		if (this.signal.aborted) return;
		const keys = this.ctx.keybindings;
		const auth = this.authorization;
		const prompt = this.prompt;
		if (keys.matches(data, "tui.select.cancel")) this.cancel();
		else if (auth && matchesKey(data, openKey)) void this.openAuthorization(auth.url);
		else if (auth && matchesKey(data, copyUrlKey)) void this.copy(auth.url, "URL");
		else if (auth?.code && matchesKey(data, copyCodeKey)) void this.copy(auth.code, "Code");
		else if (prompt && keys.matches(data, "tui.select.confirm")) {
			prompt.finish({ value: prompt.input.getValue() });
		} else prompt?.input.handleInput(data);
	}

	render(width: number): string[] {
		const { theme } = this.ctx;
		const prompt = this.prompt;
		const body = this.content.flatMap((text) => textRows(text, 1, width));
		const hints = this.failed ? ["Press any key to close"] : [keyHint(this.ctx, "tui.select.cancel", "cancel")];
		const auth = this.authorization;
		if (auth && !this.failed) {
			if (this.options.openBrowser) hints.push(rawKeyHint(this.ctx, openKey, "open browser"));
			if (this.options.copyText) {
				hints.push(rawKeyHint(this.ctx, copyUrlKey, "copy URL"));
				if (auth.code) hints.push(rawKeyHint(this.ctx, copyCodeKey, "copy code"));
			}
		}
		if (prompt) {
			body.push(...textRows(theme.fg("text", sanitizeText(prompt.message)), 1, width));
			if (prompt.options.hint) body.push(...textRows(theme.fg("dim", prompt.options.hint), 1, width));
			if (prompt.options.secret) {
				const status = prompt.input.getValue() ? "Secret entered. Press Enter to submit." : "Enter the secret.";
				body.push(...textRows(theme.fg("dim", status), 1, width));
			} else body.push(...indentLines(prompt.input.render(Math.max(1, width - 2)), 1, width));
			hints.unshift(keyHint(this.ctx, "tui.select.confirm", "submit"));
		}
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, `Log in to ${sanitizeLine(this.options.providerName)}`, width),
			blankRow(width),
			...this.authorizationRows(width),
			...body,
			blankRow(width),
			...hintRows(hints, width),
		]);
	}

	invalidate(): void {
		this.prompt?.input.invalidate();
	}

	cancel(): void {
		if (this.signal.aborted) return;
		this.abortController.abort(new Error("Login cancelled"));
		this.options.onCancel?.();
	}

	private showAuthorization(): void {
		const auth = this.authorization;
		if (!auth) return;
		this.browserStatus = undefined;
		this.clipboardStatus = undefined;
		this.options.onChange?.();
		void this.openAuthorization(auth.url);
	}

	private async openAuthorization(url: string): Promise<void> {
		if (!this.options.openBrowser) return;
		const attempt = ++this.browserAttempt;
		let started: boolean;
		try {
			started = await this.options.openBrowser(url);
		} catch {
			started = false;
		}
		if (this.signal.aborted || attempt !== this.browserAttempt) return;
		this.browserStatus = started ? undefined : "Could not start a browser. Please open the URL yourself.";
		this.options.onChange?.();
	}

	private async copy(text: string, label: string): Promise<void> {
		if (!this.options.copyText) return;
		try {
			await this.options.copyText(text);
			this.clipboardStatus = `${label} copied.`;
		} catch {
			this.clipboardStatus = `Could not copy ${label}.`;
		}
		if (!this.signal.aborted) this.options.onChange?.();
	}

	private authorizationRows(width: number): string[] {
		const auth = this.authorization;
		if (!auth) return [];
		const { theme } = this.ctx;
		const shown = sanitizeLine(auth.url);
		const parsed = URL.parse(auth.url);
		const link = this.options.hyperlinks && (parsed?.protocol === "https:" || parsed?.protocol === "http:");
		return [
			theme.fg("text", "Open this URL in your browser:"),
			theme.fg("accent", link ? hyperlink(shown, parsed.href) : shown),
			auth.instructions && theme.fg("warning", sanitizeText(auth.instructions)),
			this.browserStatus && theme.fg("warning", this.browserStatus),
			auth.code && theme.fg("warning", `Enter code: ${sanitizeLine(auth.code)}`),
			this.clipboardStatus && theme.fg("dim", this.clipboardStatus),
		].flatMap((text) => (text ? textRows(text, 1, width) : []));
	}
}
