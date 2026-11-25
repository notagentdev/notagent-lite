/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { BRACKETED_PASTE_START, PasteBuffer } from "./paste-buffer.ts";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const MAX_SEQUENCE_LENGTH = 4096;
// Color and program-status OSC replies, XTVersion, and Kitty graphics replies.
// Until their header is complete, the input may be batched legacy Alt keystrokes.
const TERMINAL_REPLY_HEADER_PATTERN = /^\x1b(?:\](?:1[01];|4;\d{1,3};|7501;\?)|P>\||_G(?:[a-z]=\d+,)*[a-z]=\d+;)/;

function isControlString(data: string): boolean {
	return data.startsWith(`${ESC}]`) || data.startsWith(`${ESC}P`) || data.startsWith(`${ESC}_`);
}

/**
 * Check if a string is a complete escape sequence or needs more data
 */
function isCompleteSequence(data: string): "complete" | "incomplete" | "not-escape" {
	if (!data.startsWith(ESC)) {
		return "not-escape";
	}

	if (data.length === 1) {
		return "incomplete";
	}

	const afterEsc = data.slice(1);

	// CSI sequences: ESC [
	if (afterEsc.startsWith("[")) {
		// Check for old-style mouse sequence: ESC[M + 3 bytes
		if (afterEsc.startsWith("[M")) {
			// Old-style mouse needs ESC[M + 3 bytes = 6 total
			return data.length >= 6 ? "complete" : "incomplete";
		}
		return isCompleteCsiSequence(data);
	}

	// OSC sequences: ESC ]
	if (afterEsc.startsWith("]")) {
		return isCompleteOscSequence(data);
	}

	// DCS sequences: ESC P ... ESC \ (includes XTVersion responses)
	if (afterEsc.startsWith("P")) {
		return isCompleteDcsSequence(data);
	}

	// APC sequences: ESC _ ... ESC \ (includes Kitty graphics responses)
	if (afterEsc.startsWith("_")) {
		return isCompleteApcSequence(data);
	}

	// SS3 sequences: ESC O
	if (afterEsc.startsWith("O")) {
		// ESC O followed by a single character
		return afterEsc.length >= 2 ? "complete" : "incomplete";
	}

	// Meta key sequences: ESC followed by a single character
	if (afterEsc.length === 1) {
		return "complete";
	}

	// Unknown escape sequence - treat as complete
	return "complete";
}

/**
 * Check if CSI sequence is complete
 * CSI sequences: ESC [ ... followed by a final byte (0x40-0x7E)
 */
function isCompleteCsiSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}[`)) {
		return "complete";
	}

	// Need at least ESC [ and one more character
	if (data.length < 3) {
		return "incomplete";
	}

	const payload = data.slice(2);

	// CSI sequences end with a byte in the range 0x40-0x7E (@-~)
	// This includes all letters and several special characters
	const lastChar = payload[payload.length - 1];
	const lastCharCode = lastChar.charCodeAt(0);

	if (lastCharCode >= 0x40 && lastCharCode <= 0x7e) {
		// Special handling for SGR mouse sequences
		// Format: ESC[<B;X;Ym or ESC[<B;X;YM
		if (payload.startsWith("<")) {
			// Must have format: <digits;digits;digits[Mm]
			const mouseMatch = /^<\d+;\d+;\d+[Mm]$/.test(payload);
			if (mouseMatch) {
				return "complete";
			}
			// If it ends with M or m but doesn't match the pattern, still incomplete
			if (lastChar === "M" || lastChar === "m") {
				// Check if we have the right structure
				const parts = payload.slice(1, -1).split(";");
				if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
					return "complete";
				}
			}

			return "incomplete";
		}

		return "complete";
	}

	return "incomplete";
}

/**
 * Check if OSC sequence is complete
 * OSC sequences: ESC ] ... ST (where ST is ESC \ or BEL)
 */
function isCompleteOscSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}]`)) {
		return "complete";
	}

	// OSC sequences end with ST (ESC \) or BEL (\x07)
	if (data.endsWith(`${ESC}\\`) || data.endsWith("\x07")) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if DCS (Device Control String) sequence is complete
 * DCS sequences: ESC P ... ST (where ST is ESC \)
 * Used for XTVersion responses like ESC P >| ... ESC \
 */
function isCompleteDcsSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}P`)) {
		return "complete";
	}

	// DCS sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if APC (Application Program Command) sequence is complete
 * APC sequences: ESC _ ... ST (where ST is ESC \)
 * Used for Kitty graphics responses like ESC _ G ... ESC \
 */
function isCompleteApcSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}_`)) {
		return "complete";
	}

	// APC sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Split accumulated buffer into complete sequences
 */
function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	const match = sequence.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

// A new escape aborts a control string unless it is part of ST.
function replyEnd(data: string, allowBell: boolean, from: number): number | undefined {
	for (let i = from; i < data.length; i++) {
		const char = data[i];
		if (char === "\x18" || char === "\x1a" || (allowBell && char === "\x07")) return i + 1;
		if (char === ESC && i + 1 < data.length) return data[i + 1] === "\\" ? i + 2 : i;
	}
	return undefined;
}

function extractCompleteSequences(buffer: string): {
	sequences: string[];
	remainder: string;
	discardedReply?: { allowBell: boolean };
} {
	const sequences: string[] = [];
	let pos = 0;
	while (pos < buffer.length) {
		const remaining = buffer.slice(pos);
		if (!remaining.startsWith(ESC)) {
			const codepoint = remaining.codePointAt(0);
			if (codepoint === undefined) break;
			const char = String.fromCodePoint(codepoint);
			sequences.push(char);
			pos += char.length;
			continue;
		}

		const reply = TERMINAL_REPLY_HEADER_PATTERN.exec(remaining);
		if (reply) {
			const allowBell = remaining.startsWith(`${ESC}]`);
			const end = replyEnd(remaining, allowBell, reply[0].length);
			if (end === undefined) {
				if (remaining.length <= MAX_SEQUENCE_LENGTH) return { sequences, remainder: remaining };
				return { sequences, remainder: remaining.endsWith(ESC) ? ESC : "", discardedReply: { allowBell } };
			}
			const last = remaining[end - 1];
			if (end <= MAX_SEQUENCE_LENGTH && (last === "\x07" || remaining.slice(end - 2, end) === `${ESC}\\`)) {
				sequences.push(remaining.slice(0, end));
			}
			pos += end;
			continue;
		}

		if (remaining.startsWith(ESC + ESC)) {
			// The legacy Alt+Escape pair is ambiguous with a raw Escape followed by a Kitty sequence.
			const next = remaining[2];
			if (next === undefined) return { sequences, remainder: remaining };
			if ("[]OP_".includes(next)) {
				sequences.push(ESC);
				pos++;
				continue;
			}
		}

		let seqEnd = 1;
		const limit = Math.min(remaining.length, MAX_SEQUENCE_LENGTH);
		while (seqEnd <= limit && isCompleteSequence(remaining.slice(0, seqEnd)) === "incomplete") seqEnd++;
		if (seqEnd <= limit) {
			sequences.push(remaining.slice(0, seqEnd));
			pos += seqEnd;
		} else if (limit === MAX_SEQUENCE_LENGTH) {
			// An oversized unrecognized prefix is malformed. Resynchronize at the next escape or chunk.
			const nextEscape = remaining.indexOf(ESC, limit);
			pos += nextEscape === -1 ? remaining.length : nextEscape;
		} else {
			return { sequences, remainder: remaining };
		}
	}
	return { sequences, remainder: "" };
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete keyboard or mouse sequence
	 * (default: 50ms). Strings with a recognized terminal reply header wait for
	 * their terminator instead, so delayed replies cannot become keypresses.
	 * Ambiguous legacy Alt-key input still uses this timeout.
	 */
	timeout?: number;
	/**
	 * Maximum time to wait after a lone ESC before treating it as Escape
	 * (default: 10ms). Increase for high-latency Alt+key input (SSH).
	 */
	escapeTimeout?: number;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer: string = "";
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private decoder = new StringDecoder("utf8");
	private paste: PasteBuffer | undefined;
	private discardedReply: { allowBell: boolean } | undefined;
	private pendingKittyPrintableCodepoint: number | undefined;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
	}

	public process(data: string | Buffer): void {
		const str = Buffer.isBuffer(data) ? this.decoder.write(data) : this.decoder.end() + data;
		if (str.length === 0 && Buffer.isBuffer(data) && data.length > 0) return;
		this.processText(str);
	}

	private processText(str: string): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		if (this.discardedReply) {
			const data = this.buffer + str;
			const end = replyEnd(data, this.discardedReply.allowBell, 0);
			if (end === undefined) {
				this.buffer = data.endsWith(ESC) ? ESC : "";
				return;
			}
			this.discardedReply = undefined;
			this.buffer = "";
			str = data.slice(end);
			if (!str) return;
		}
		if (this.paste) {
			const result = this.paste.push(str);
			if (result) {
				this.paste = undefined;
				this.pendingKittyPrintableCodepoint = undefined;
				if (result.content !== undefined) this.emit("paste", result.content);
				if (result.remaining) this.processText(result.remaining);
			}
			return;
		}
		if (!str && !this.buffer) {
			this.emitDataSequence("");
			return;
		}
		this.buffer += str;
		const start = this.buffer.indexOf(BRACKETED_PASTE_START);
		if (start !== -1) {
			const before = this.buffer.slice(0, start);
			const result = extractCompleteSequences(before);
			for (const sequence of result.sequences) this.emitDataSequence(sequence);
			if (result.remainder === ESC && !result.discardedReply) this.emitDataSequence(ESC);
			const content = this.buffer.slice(start + BRACKETED_PASTE_START.length);
			this.buffer = "";
			this.paste = new PasteBuffer();
			this.pendingKittyPrintableCodepoint = undefined;
			this.processText(content);
			return;
		}

		const result = extractCompleteSequences(this.buffer);
		this.buffer = result.remainder;
		this.discardedReply = result.discardedReply;

		for (const sequence of result.sequences) {
			this.emitDataSequence(sequence);
		}

		if (this.buffer.length > 0 && !this.discardedReply) {
			// Only a recognizable reply header establishes a delimited string.
			// Flushing it would turn a delayed tail into text and an OSC's BEL
			// terminator into Ctrl+G (the external editor shortcut). Other input,
			// including Alt+] followed by text, must retain bounded recovery.
			if (TERMINAL_REPLY_HEADER_PATTERN.test(this.buffer)) return;
			const timeoutMs = (this.buffer === ESC || this.buffer === ESC + ESC) ? this.escapeTimeoutMs : this.timeoutMs;
			this.timeout = setTimeout(() => {
				const flushed = this.flush();

				for (const sequence of flushed) {
					if (sequence.length > 2 && isControlString(sequence)) {
						// Recover the Alt key and reparse its tail so batched text,
						// Enter, and control keys are not swallowed as one event.
						this.emitDataSequence(sequence.slice(0, 2));
						this.processText(sequence.slice(2));
					} else {
						this.emitDataSequence(sequence);
					}
				}
			}, timeoutMs);
		}
	}

	private emitDataSequence(sequence: string): void {
		const codepoint = sequence.codePointAt(0);
		const rawCodepoint = codepoint !== undefined && String.fromCodePoint(codepoint) === sequence ? codepoint : undefined;
		if (rawCodepoint !== undefined && rawCodepoint === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}

		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	flush(): string[] {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		const pending = this.decoder.end();
		const data = this.discardedReply || TERMINAL_REPLY_HEADER_PATTERN.test(this.buffer) ? "" : this.buffer;
		const sequences = data || pending ? [data + pending] : [];
		this.discardedReply = undefined;
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		return sequences;
	}

	clear(): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		this.buffer = "";
		this.paste = undefined;
		this.discardedReply = undefined;
		this.decoder = new StringDecoder("utf8");
		this.pendingKittyPrintableCodepoint = undefined;
	}

	getBuffer(): string {
		return this.buffer;
	}

	destroy(): void {
		this.clear();
	}
}
