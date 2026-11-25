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
import { getActiveTheme, liveTheme } from "./active-theme.ts";

export type Theme = ThemeContract;
export const Theme = UiTheme;

function followTheme<T>(create: (theme: UiTheme) => T): () => T {
	let theme = getActiveTheme();
	let style = create(theme);
	return () => {
		const active = getActiveTheme();
		if (active !== theme) {
			style = create(active);
			theme = active;
		}
		return style;
	};
}

export function getMarkdownTheme(): ReturnType<typeof markdownTheme> {
	const style = followTheme(markdownTheme);
	return {
		heading: (text) => style().heading(text),
		link: (text) => style().link(text),
		linkUrl: (text) => style().linkUrl(text),
		code: (text) => style().code(text),
		codeBlock: (text) => style().codeBlock(text),
		codeBlockBorder: (text) => style().codeBlockBorder(text),
		quote: (text) => style().quote(text),
		quoteBorder: (text) => style().quoteBorder(text),
		hr: (text) => style().hr(text),
		listBullet: (text) => style().listBullet(text),
		bold: (text) => style().bold(text),
		italic: (text) => style().italic(text),
		underline: (text) => style().underline(text),
		strikethrough: (text) => style().strikethrough(text),
		highlightCode,
	};
}

export function getSelectListTheme(): ReturnType<typeof selectListTheme> {
	const style = followTheme(selectListTheme);
	return {
		selectedPrefix: (text) => style().selectedPrefix(text),
		selectedText: (text) => style().selectedText(text),
		description: (text) => style().description(text),
		scrollInfo: (text) => style().scrollInfo(text),
		noMatch: (text) => style().noMatch(text),
	};
}

export function getSettingsListTheme(): ReturnType<typeof settingsListTheme> {
	const style = followTheme(settingsListTheme);
	return {
		label: (text, selected) => style().label(text, selected),
		value: (text, selected) => style().value(text, selected),
		description: (text) => style().description(text),
		get cursor() {
			return liveTheme.fg("accent", "→ ");
		},
		hint: (text) => style().hint(text),
	};
}

export function getEditorTheme(): ReturnType<typeof editorTheme> {
	const style = followTheme(editorTheme);
	return {
		borderColor: (text) => style().borderColor(text),
		selectList: getSelectListTheme(),
		prompt: (text) => liveTheme.fg("muted", text),
		bashModeBorderColor: (text) => liveTheme.fg("bashMode", text),
	};
}

export function highlightCode(code: string, language?: string): string[] {
	return highlight(getActiveTheme(), code, language);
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
	return renderDiffRows(getActiveTheme(), diff, language)
		.map((line) => `${line}\x1b[0m`)
		.join("\n");
}
