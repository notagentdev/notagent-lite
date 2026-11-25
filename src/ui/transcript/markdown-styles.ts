import type { MarkdownStyle } from "../markdown/chat-markdown.ts";

/** Assistant answers: no padding, default foreground, JSON answers as fenced blocks. */
export const ASSISTANT_TEXT: MarkdownStyle = { paddingX: 0, jsonAnswers: true };

/** User messages: `userMessageText`, the user's own list markers and backslash escapes kept as typed. */
export const USER_TEXT: MarkdownStyle = {
	paddingX: 0,
	defaultStyle: (theme) => ({ color: (text) => theme.fg("userMessageText", text) }),
	options: { preserveOrderedListMarkers: true, preserveBackslashEscapes: true },
};

/** Expanded thinking: italic `thinkingText` at the given padding. */
export function thinkingText(paddingX: number): MarkdownStyle {
	return {
		paddingX,
		defaultStyle: (theme) => ({ color: (text) => theme.fg("thinkingText", text), italic: true }),
	};
}

/** Bodies of message blocks (compaction, branch, skill, custom): `customMessageText` in the body column. */
export const MESSAGE_BODY: MarkdownStyle = {
	paddingX: 2,
	defaultStyle: (theme) => ({ color: (text) => theme.fg("customMessageText", text) }),
};
