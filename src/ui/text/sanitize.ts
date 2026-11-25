import { stripTerminalSequences } from "@notagent-lite/tui";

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

/** Collapses already neutralised text to one line: every run of line breaks and tabs becomes one space. */
export function oneLine(text: string): string {
	return text.replace(/[\n\t]+/g, " ");
}

/** Neutralises text and collapses it to one line. */
export function sanitizeLine(text: string): string {
	return oneLine(sanitizeText(text));
}

/**
 * A copy of JSON-like data (tool arguments) with every string neutralised; plain objects and arrays are copied,
 * other values kept.
 */
export function sanitizeJson(value: unknown): unknown {
	if (typeof value === "string") return sanitizeText(value);
	if (Array.isArray(value)) return value.map(sanitizeJson);
	if (isPlainObject(value)) return sanitizeRecord(value);
	return value;
}

/** {@link sanitizeJson} for a record: keys and string values neutralised. */
export function sanitizeRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) copy[sanitizeText(key)] = sanitizeJson(entry);
	return copy;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}
