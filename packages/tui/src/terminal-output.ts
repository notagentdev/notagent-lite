import type { Terminal } from "./terminal.ts";

const MAX_WRITE_CHARS = 64 * 1024;

function* boundedChunks(parts: Iterable<string>): Generator<string> {
	let chunk = "";
	for (const part of parts) {
		let start = 0;
		while (start < part.length) {
			let end = Math.min(part.length, start + MAX_WRITE_CHARS - chunk.length);
			const last = part.charCodeAt(end - 1);
			const next = part.charCodeAt(end);
			if (end > start && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
			chunk += part.slice(start, end);
			start = end;
			if (start < part.length || chunk.length === MAX_WRITE_CHARS) {
				yield chunk;
				chunk = "";
			}
		}
	}
	if (chunk) yield chunk;
}

export function writeTerminalChunks(terminal: Terminal, parts: Iterable<string>): void {
	const chunks = boundedChunks(parts);
	if (terminal.writeChunks) terminal.writeChunks(chunks);
	else for (const chunk of chunks) terminal.write(chunk);
}

export function* replayTerminalLines(lines: readonly string[]): Generator<string> {
	for (let row = 0; row < lines.length; row++) {
		yield row === 0 ? "\r\x1b[2K" : "\r\n\x1b[2K";
		yield lines[row] ?? "";
	}
}
