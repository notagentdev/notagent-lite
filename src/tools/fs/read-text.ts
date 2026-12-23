import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "../output/index.ts";
import type { ReadToolDetails } from "../types.ts";
import { checkAbort } from "./paths.ts";

// Preserve the Number schema and keep continuation tokens outside the line-offset range.
export const BYTE_OFFSET = 2 ** 52;
const MAX_LINE_OFFSET = 2 ** 32 - 1;

export function validateReadRange(offset = 1, limit?: number): void {
	if (!Number.isSafeInteger(offset) || offset < 1 || (offset > MAX_LINE_OFFSET && offset < BYTE_OFFSET)) {
		throw new RangeError("offset must be a positive integer in the supported line range or a byte continuation offset");
	}
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LINE_OFFSET)) {
		throw new RangeError("limit must be an integer between 1 and 4294967295");
	}
}

function decodeText(bytes: Uint8Array, decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })): string {
	let text: string;
	try {
		text = decoder.decode(bytes);
	} catch (error) {
		throw new Error("Cannot read binary file as text. The file is not valid UTF-8.", { cause: error });
	}
	// A form feed separates the pages of some C and Python sources.
	if (/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(text)) {
		throw new Error("Cannot read binary file as text. The file contains binary control bytes.");
	}
	return text;
}

interface TextPage {
	text: string;
	details?: ReadToolDetails;
}

function byteResult(bytes: Buffer, start: number, line?: number, lineEnd?: number): TextPage {
	if (lineEnd === undefined && bytes.length <= DEFAULT_MAX_BYTES) return { text: decodeText(bytes) };
	let end = Math.min(DEFAULT_MAX_BYTES, lineEnd ?? DEFAULT_MAX_BYTES);
	if (end < bytes.length && end !== lineEnd) {
		// Preserve a complete final code point without validating bytes past the page.
		let lead = end - 1;
		while (lead > 0 && lead > end - 4 && ((bytes[lead] ?? 0) & 0xc0) === 0x80) lead--;
		const byte = bytes[lead] ?? 0;
		const width =
			byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
		if (end - lead < width) end = lead;
	}
	const text = decodeText(bytes.subarray(0, end));
	const truncation = truncateHead(text);
	truncation.truncated = true;
	truncation.truncatedBy = end === lineEnd ? "lines" : "bytes";
	truncation.totalBytes = bytes.length;
	truncation.lastLinePartial = !text.endsWith("\n");
	truncation.firstLineExceedsLimit = line !== undefined;
	const prefix = line === undefined ? "" : `Line ${line} exceeds the ${formatSize(DEFAULT_MAX_BYTES)} limit. `;
	return {
		text: `${text}\n\n[${prefix}Showing bytes ${start + 1}-${start + end}. Use offset=${BYTE_OFFSET + start + end} to continue by byte.]`,
		details: { truncation },
	};
}

export async function readBytePage(
	chunks: AsyncIterable<Uint8Array>,
	start: number,
	limit: number | undefined,
	signal?: AbortSignal,
): Promise<TextPage> {
	const parts: Buffer[] = [];
	let length = 0;
	const maxLines = Math.min(limit ?? DEFAULT_MAX_LINES, DEFAULT_MAX_LINES);
	let lines = 0;
	let lineEnd: number | undefined;
	for await (const chunk of chunks) {
		checkAbort(signal);
		const accepted = Buffer.from(
			chunk.buffer,
			chunk.byteOffset,
			Math.min(chunk.length, DEFAULT_MAX_BYTES + 4 - length),
		);
		parts.push(accepted);
		if (lineEnd === undefined) {
			for (let next = accepted.indexOf(10); next >= 0; next = accepted.indexOf(10, next + 1)) {
				if (++lines === maxLines) {
					lineEnd = length + next + 1;
					break;
				}
			}
		}
		length += accepted.length;
		if (length > DEFAULT_MAX_BYTES || (lineEnd !== undefined && length > lineEnd)) {
			return byteResult(Buffer.concat(parts, length), start, undefined, lineEnd);
		}
	}
	checkAbort(signal);
	if (!length && start) throw new Error(`Byte offset ${start} is beyond end of file`);
	return byteResult(Buffer.concat(parts, length), start);
}

export async function readLinePage(
	chunks: AsyncIterable<Uint8Array>,
	offset: number,
	limit: number | undefined,
	size?: number,
	signal?: AbortSignal,
): Promise<TextPage> {
	const cap = Math.min(limit ?? DEFAULT_MAX_LINES, DEFAULT_MAX_LINES);
	const rows: string[] = [];
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let line = 1;
	let position = 0;
	let lineStart = 0;
	let rowBytes = 0;
	let selectedBytes = 0;
	let selectedStart = 0;
	let lineParts: Buffer[] = [];

	type Totals = { fileLines: number; bytes: number; lines: number };

	function finish(more: boolean, overflow: boolean, totals?: Totals): TextPage {
		const knownLines = totals?.fileLines;
		const raw = rows.join("\n");
		const truncation = truncateHead(raw);
		if (!overflow && !truncation.truncated && (!more || cap === limit)) {
			if (!more) return { text: raw };
			const next = offset + rows.length;
			const remaining = knownLines === undefined ? "More lines in file" : `${knownLines - next + 1} more lines in file`;
			return { text: `${raw}\n\n[${remaining}. Use offset=${next} to continue.]` };
		}
		const clippedByBytes = overflow || truncation.truncated;
		if (!truncation.truncated) truncation.outputLines = rows.length;
		truncation.truncated = true;
		truncation.truncatedBy = clippedByBytes ? "bytes" : "lines";
		truncation.totalLines = totals?.lines ?? rows.length + Number(more);
		truncation.totalBytes =
			totals?.bytes ??
			(size !== undefined && limit === undefined
				? Math.max(selectedBytes + rowBytes, size - selectedStart)
				: selectedBytes + rowBytes);
		const end = offset + truncation.outputLines - 1;
		const total = knownLines === undefined ? "" : ` of ${knownLines}`;
		const byteLimit = clippedByBytes ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : "";
		return {
			text: `${truncation.content}\n\n[Showing lines ${offset}-${end}${total}${byteLimit}. Use offset=${end + 1} to continue.]`,
			details: { truncation },
		};
	}

	for await (const chunk of chunks) {
		checkAbort(signal);
		if (!chunk.length) continue;
		const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const eofInChunk = size === position + buffer.length;
		function totalFrom(index: number): Totals | undefined {
			if (!eofInChunk) return undefined;
			let fileLines = line;
			let rangeEnd = buffer.length;
			const lastSelected = limit === undefined ? Infinity : offset + limit - 1;
			for (let next = buffer.indexOf(10, index); next >= 0; next = buffer.indexOf(10, next + 1)) {
				if (fileLines === lastSelected) rangeEnd = next;
				fileLines++;
			}
			const bytes = Math.max(0, position + rangeEnd - selectedStart);
			const lines = Math.min(fileLines - offset + 1, limit ?? Infinity);
			const endsWithNewline = rangeEnd > 0 && buffer[rangeEnd - 1] === 10;
			return { fileLines, bytes, lines: bytes === 0 ? 0 : lines - Number(endsWithNewline) };
		}
		for (let cursor = 0; cursor < buffer.length; ) {
			const newline = buffer.indexOf(10, cursor);
			const end = newline < 0 ? buffer.length : newline;
			if (line >= offset) {
				if (line === offset) selectedStart = lineStart;
				if (rows.length === cap) return finish(true, false, totalFrom(cursor));
				const separator = rows.length > 0 ? 1 : 0;
				const available = DEFAULT_MAX_BYTES - selectedBytes - separator - rowBytes;
				const added = end - cursor;
				if (added > available && rows.length > 0) {
					rowBytes += added;
					return finish(true, true, totalFrom(cursor));
				}
				const part = buffer.subarray(cursor, Math.min(end, cursor + Math.max(0, available) + 4));
				rowBytes += part.length;
				if (part.length) lineParts.push(part);
				if (rowBytes > DEFAULT_MAX_BYTES) {
					return byteResult(Buffer.concat(lineParts, rowBytes), lineStart, line);
				}
				if (newline >= 0) {
					rows.push(decodeText(Buffer.concat(lineParts, rowBytes), decoder));
					selectedBytes += rowBytes + separator;
					lineParts = [];
					rowBytes = 0;
				}
			}
			if (newline < 0) break;
			cursor = newline + 1;
			lineStart = position + cursor;
			line++;
		}
		position += chunk.length;
	}
	checkAbort(signal);
	if (line < offset) throw new Error(`Offset ${offset} is beyond end of file (${line} lines total)`);
	if (rows.length === cap) {
		// A final newline is a valid empty line for offset, but is outside the selected preview.
		if (limit === cap) {
			return finish(true, false, { fileLines: line, bytes: selectedBytes, lines: rows.length });
		}
		rows.push("");
		return finish(false, false, { fileLines: line, bytes: position - selectedStart, lines: line - offset });
	}
	rows.push(decodeText(Buffer.concat(lineParts, rowBytes), decoder));
	return finish(false, false, {
		fileLines: line,
		bytes: position - selectedStart,
		lines: line - offset + Number(rowBytes > 0),
	});
}
