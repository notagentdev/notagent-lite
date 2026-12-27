import { TextDecoder } from "node:util";
import { SessionFormatError } from "./tree.ts";

type Expected = "key" | "key-or-end" | "colon" | "value" | "value-or-end" | "object-end" | "array-end";

const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const partialNumber = /^(?:-|-?(?:0|[1-9]\d*)(?:\.|(?:\.\d+)?[eE][+-]?))$/;
const literals = ["true", "false", "null"];
const hexDigit = /^[\da-f]$/i;

function isWhitespace(char: string | undefined): boolean {
	return char === " " || char === "\t" || char === "\r";
}

/** Returns the index after the string, or past EOF for a valid incomplete string. */
function stringEnd(text: string, start: number): number | undefined {
	if (text[start] !== '"') return undefined;
	for (let index = start + 1; index < text.length; index++) {
		const char = text.charCodeAt(index);
		if (char === 34) return index + 1;
		if (char < 32) return undefined;
		if (char !== 92) continue;

		const escaped = text[++index];
		if (escaped === undefined) break;
		if ('"\\/bfnrt'.includes(escaped)) continue;
		if (escaped !== "u") return undefined;
		for (let digit = 0; digit < 4; digit++) {
			const unit = text[++index];
			if (unit === undefined) return text.length + 1;
			if (!hexDigit.test(unit)) return undefined;
		}
	}
	return text.length + 1;
}

/** Check that the unterminated line is a prefix of a JSON object, rather than a syntax error. */
function isIncompleteRecord(text: string): boolean {
	let index = 0;
	while (isWhitespace(text[index])) index++;
	if (text[index++] !== "{") return false;

	const stack: Expected[] = ["key-or-end"];
	while (stack.length) {
		while (isWhitespace(text[index])) index++;
		if (index >= text.length) return true;
		const expected = stack.pop();
		const char = text[index];
		if (
			(char === "}" && (expected === "key-or-end" || expected === "object-end")) ||
			(char === "]" && (expected === "value-or-end" || expected === "array-end"))
		) {
			index++;
			continue;
		}
		switch (expected) {
			case "key":
			case "key-or-end": {
				const end = stringEnd(text, index);
				if (end === undefined) return false;
				stack.push("colon");
				index = end;
				break;
			}
			case "colon":
				if (char !== ":") return false;
				stack.push("object-end", "value");
				index++;
				break;
			case "object-end":
			case "array-end":
				if (char !== ",") return false;
				if (expected === "object-end") stack.push("key");
				else stack.push("array-end", "value");
				index++;
				break;
			case "value":
			case "value-or-end": {
				if (expected === "value-or-end") stack.push("array-end");
				if (char === "{" || char === "[") {
					stack.push(char === "{" ? "key-or-end" : "value-or-end");
					index++;
					break;
				}
				if (char === '"') {
					const end = stringEnd(text, index);
					if (end === undefined) return false;
					index = end;
					break;
				}
				const start = index;
				let next = text[index];
				while (next && !isWhitespace(next) && !",]}".includes(next)) next = text[++index];
				const value = text.slice(start, index);
				if (literals.includes(value) || number.test(value)) break;
				return (
					Boolean(value) &&
					index === text.length &&
					(literals.some((literal) => literal.startsWith(value)) || partialNumber.test(value))
				);
			}
		}
	}
	return false;
}

function decodeCompleteLines(bytes: Buffer, decoder: TextDecoder): string {
	try {
		return decoder.decode(bytes);
	} catch (error) {
		const lines = bytes.toString("latin1").split("\n");
		for (const [index, line] of lines.entries()) {
			try {
				decoder.decode(Buffer.from(line, "latin1"));
			} catch (lineError) {
				throw new SessionFormatError(index + 1, "invalid UTF-8", lineError);
			}
		}
		throw error;
	}
}

/**
 * The journal text of a session file. `line` is set when the end of the file is damaged and only `keptBytes` are valid.
 * A power loss can leave NUL bytes there: the file system had extended the file, but not yet written the data.
 */
export function readJournalBytes(bytes: Buffer): { content: string; keptBytes: number; line?: number } {
	let end = bytes.length;
	while (end > 0 && bytes[end - 1] === 0) end--;
	if (end === 0 || end === bytes.length) return readTail(bytes);
	const { content, keptBytes, line } = readTail(bytes.subarray(0, end));
	return { content, keptBytes, line: line ?? content.split("\n").length };
}

function readTail(bytes: Buffer): { content: string; keptBytes: number; line?: number } {
	const lastLine = bytes.lastIndexOf(10) + 1;
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const content = decodeCompleteLines(bytes.subarray(0, lastLine), decoder);
	if (lastLine === bytes.length) return { content, keptBytes: lastLine };

	const tail = bytes.subarray(lastLine);
	const lineNumber = () => content.split("\n").length;
	let final: string;
	try {
		final = decoder.decode(tail, { stream: true });
	} catch (error) {
		throw new SessionFormatError(lineNumber(), "invalid UTF-8", error);
	}
	const incompleteUtf8 = Buffer.byteLength(final) !== tail.length;
	try {
		JSON.parse(final);
	} catch (error) {
		// An unfinished multibyte character can only be part of an unfinished JSON string.
		if (lastLine > 0 && isIncompleteRecord(incompleteUtf8 ? `${final}é` : final)) {
			return { content, keptBytes: lastLine, line: lineNumber() };
		}
		throw new SessionFormatError(lineNumber(), "invalid JSON", error);
	}
	if (incompleteUtf8) throw new SessionFormatError(lineNumber(), "invalid UTF-8 following a complete record");
	return { content: content + final, keptBytes: bytes.length };
}
