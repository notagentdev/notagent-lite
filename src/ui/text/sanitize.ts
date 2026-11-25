import { stripTerminalSequences } from "@better-pi/tui";

// C0 controls except tab (\t) and line feed (\n), DEL, and the C1 range.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Makes text from the model, a tool or the user safe for layout: escape sequences are removed, CRLF and lone
 * CR become LF, and every other control character except tab and LF is dropped. Styling is added afterwards
 * by the components, never taken over from the content.
 */
export function sanitizeText(text: string): string {
	const withoutSequences = stripTerminalSequences(text);
	return withoutSequences.replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS, "");
}

/** Collapses text to one line: sanitized, every run of line breaks and tabs replaced by one space. */
export function sanitizeLine(text: string): string {
	return sanitizeText(text).replace(/[\n\t]+/g, " ");
}
