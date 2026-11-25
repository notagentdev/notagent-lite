import {
	CancellableLoader,
	Container,
	getKeybindings,
	type Keybinding,
	Loader,
	Spacer,
	Text,
	type TUI,
} from "@better-pi/tui";
import {
	createKeybindingHints,
	getEditorTheme as editorTheme,
	getLanguageFromPath,
	highlightCode as highlight,
	getMarkdownTheme as markdownTheme,
	renderDiffRows,
	getSelectListTheme as selectListTheme,
	getSettingsListTheme as settingsListTheme,
	DynamicBorder as UiDynamicBorder,
	Theme as UiTheme,
} from "../ui/index.ts";
import type { Theme as ThemeContract } from "../ui/types.ts";
import { liveTheme } from "./active-theme.ts";

export type Theme = ThemeContract;
export const Theme = UiTheme;

export function getMarkdownTheme() {
	return markdownTheme(liveTheme);
}

export function getSelectListTheme() {
	return selectListTheme(liveTheme);
}

export function getSettingsListTheme() {
	const style = settingsListTheme(liveTheme);
	return {
		...style,
		get cursor() {
			return liveTheme.fg("accent", "→ ");
		},
	};
}

export function getEditorTheme() {
	return editorTheme(liveTheme);
}

export function highlightCode(code: string, language?: string): string[] {
	return highlight(liveTheme, code, language);
}

function hints() {
	return createKeybindingHints(liveTheme, getKeybindings(), process.platform === "darwin");
}

export function keyText(keybinding: Keybinding): string {
	return hints().keyText(keybinding);
}

export function keyHint(keybinding: Keybinding, description: string): string {
	return hints().keyHint(keybinding, description);
}

export function rawKeyHint(key: string, description: string): string {
	return hints().rawKeyHint(key, description);
}

export class DynamicBorder extends UiDynamicBorder {
	constructor(color = (text: string) => liveTheme.fg("border", text)) {
		super(color);
	}

	override render(width: number): string[] {
		return super.render(Math.max(1, width));
	}
}

interface LoaderOptions {
	cancellable?: boolean;
}

export class BorderedLoader extends Container {
	readonly signal: AbortSignal;
	private readonly loader: Loader;
	private readonly cancellable: CancellableLoader | undefined;

	constructor(tui: TUI, theme: Theme, message: string, options?: LoaderOptions);
	constructor(tui: TUI, message: string, options?: LoaderOptions);
	constructor(tui: TUI, theme: Theme | string, message?: string | LoaderOptions, options?: LoaderOptions) {
		super();
		const colors = typeof theme === "string" ? liveTheme : theme;
		const text = typeof theme === "string" ? theme : message;
		const config = typeof message === "object" ? message : options;
		if (typeof text !== "string") throw new TypeError("Expected a loader message");
		const accent = (value: string) => colors.fg("accent", value);
		const muted = (value: string) => colors.fg("muted", value);
		const border = (value: string) => colors.fg("border", value);
		this.cancellable = config?.cancellable === false ? undefined : new CancellableLoader(tui, accent, muted, text);
		this.loader = this.cancellable ?? new Loader(tui, accent, muted, text);
		this.signal = this.cancellable?.signal ?? new AbortController().signal;
		this.addChild(new DynamicBorder(border));
		this.addChild(this.loader);
		if (this.cancellable) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(keyHint("tui.select.cancel", "cancel"), 1, 0));
		}
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder(border));
	}

	set onAbort(handler: (() => void) | undefined) {
		if (this.cancellable) this.cancellable.onAbort = handler;
	}

	handleInput(data: string): void {
		this.cancellable?.handleInput(data);
	}

	dispose(): void {
		this.loader.stop();
	}
}

export interface RenderDiffOptions {
	filePath?: string;
}

export function renderDiff(diff: string, options?: RenderDiffOptions): string {
	const language = options?.filePath && getLanguageFromPath(options.filePath);
	return renderDiffRows(liveTheme, diff, language)
		.map((line) => `${line}\x1b[0m`)
		.join("\n");
}
