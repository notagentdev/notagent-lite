import type { EditorTheme, MarkdownTheme, SelectListTheme, SettingsListTheme } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { highlightCode } from "./highlight.ts";

/** Editor colours: pi's `EditorTheme` plus the prompt glyph and the bash-mode border of the chat specification. */
export interface ChatEditorTheme extends EditorTheme {
	/** Colours the `❯` prompt (`muted`). Without it the glyph is drawn uncoloured. */
	readonly prompt?: (text: string) => string;
	/** Border colour while the draft starts with `!` (`bashMode`). Without it the border keeps its colour. */
	readonly bashModeBorderColor?: (text: string) => string;
}

/** Markdown colours (specification 9): `md*` keys, code blocks through the syntax highlighter. */
export function getMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
		highlightCode: (code, language) => highlightCode(theme, code, language),
	};
}

/** Selector colours: selected prefix and text `accent`, descriptions, scroll info and no-match `muted`. */
export function getSelectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("muted", text),
	};
}

/** Editor colours: `borderMuted` borders (`bashMode` for `!` commands), a `muted` prompt, selector colours. */
export function getEditorTheme(theme: Theme): ChatEditorTheme {
	return {
		borderColor: (text) => theme.fg("borderMuted", text),
		selectList: getSelectListTheme(theme),
		prompt: (text) => theme.fg("muted", text),
		bashModeBorderColor: (text) => theme.fg("bashMode", text),
	};
}

/** Settings list colours, as pi draws them. */
export function getSettingsListTheme(theme: Theme): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? theme.fg("accent", text) : text),
		value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
		description: (text) => theme.fg("dim", text),
		cursor: theme.fg("accent", "→ "),
		hint: (text) => theme.fg("dim", text),
	};
}
