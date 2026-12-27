import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { GrepToolInput } from "../types.ts";
import { checkAbort } from "./paths.ts";
import { isUnreadable, pathGlob, walkFiles } from "./walk.ts";

export interface GrepLine {
	path: string;
	number: number;
	text: string;
	match: boolean;
}

const MAX_REGEX_LINE_BYTES = 16 * 1024 * 1024;

class OversizedLineError extends Error {}

/** Whether a pattern names the CR itself. Every other pattern sees CRLF as one line end. */
export function namesCarriageReturn(pattern: string): boolean {
	return /\r|\\(?:r|x0d|x\{0*d\}|u000d|u\{0*d\})/i.test(pattern);
}

async function* fileLines(path: string, signal?: AbortSignal): AsyncGenerator<string> {
	const stream = createReadStream(path, { signal });
	let parts: Buffer[] = [];
	let length = 0;
	for await (const buffer of stream) {
		checkAbort(signal);
		if (!Buffer.isBuffer(buffer)) throw new TypeError("Expected a binary file stream");
		if (buffer.includes(0)) return;
		for (let cursor = 0; cursor < buffer.length; ) {
			const newline = buffer.indexOf(10, cursor);
			const end = newline < 0 ? buffer.length : newline;
			const part = buffer.subarray(cursor, end);
			length += part.length;
			if (length > MAX_REGEX_LINE_BYTES)
				throw new OversizedLineError(`Search line exceeds the built-in regex size limit: ${path}`);
			if (part.length) parts.push(part);
			if (newline < 0) break;
			yield Buffer.concat(parts, length).toString("utf8");
			parts = [];
			length = 0;
			cursor = newline + 1;
		}
	}
	if (length) yield Buffer.concat(parts, length).toString("utf8");
}

async function* searchFile(
	path: string,
	display: string,
	test: (line: string) => boolean,
	context: number,
	signal?: AbortSignal,
): AsyncGenerator<GrepLine> {
	const before = new Map<number, GrepLine>();
	let current = 0;
	let shown = 0;
	let trailing = 0;
	for await (const line of fileLines(path, signal)) {
		checkAbort(signal);
		const number = ++current;
		const text = number === 1 ? line.replace(/^\uFEFF/, "") : line;
		const match = test(text);
		const row = { path: display, number, text, match };
		if (match) {
			for (const previous of before.values()) {
				if (previous.number > shown) yield previous;
			}
			before.clear();
			trailing = number + context;
		}
		if (match || number <= trailing) {
			yield row;
			shown = number;
		} else if (context) {
			// Only the first 500 UTF-16 units can be displayed. Retain one extra code
			// point so the shared formatter can recognise a clipped line.
			before.set(number, { ...row, text: text.slice(0, 502) });
			before.delete(number - context);
		}
	}
}

export async function* grepLocal(
	root: string,
	directory: boolean,
	input: GrepToolInput,
	context: number,
	signal?: AbortSignal,
	onSkip?: () => void,
): AsyncGenerator<GrepLine> {
	checkAbort(signal);
	const source = input.literal ? input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : input.pattern;
	let pattern: RegExp;
	try {
		pattern = new RegExp(source, input.ignoreCase ? "iu" : "u");
	} catch (error) {
		throw new Error(`Invalid JavaScript regular expression: ${String(error)}`, { cause: error });
	}
	const keepsCr = namesCarriageReturn(input.pattern);
	const test = (line: string) => pattern.test(keepsCr ? line : line.replace(/\r$/, ""));
	if (!directory) {
		if ((await stat(root)).isFile()) yield* searchFile(root, basename(root), test, context, signal);
		return;
	}
	const matcher = input.glob ? pathGlob(input.glob, false, true) : undefined;
	for await (const { path, relativePath, entry } of walkFiles(root, signal, onSkip)) {
		if (entry.isFile() && (!matcher || matcher(relativePath))) {
			try {
				yield* searchFile(path, relativePath, test, context, signal);
			} catch (error) {
				if (!isUnreadable(error) && !(error instanceof OversizedLineError)) throw error;
				onSkip?.();
			}
		}
	}
}
