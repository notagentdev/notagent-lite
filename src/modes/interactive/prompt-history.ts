import { type FileHandle, mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TextDecoder } from "node:util";
import type { EditorComponent } from "@notagent-lite/tui";
import { type HistorySettings, isRecord, withFileLock } from "../../config/index.ts";
import type { SessionRuntime } from "../../core/index.ts";
import { writeFileAtomic } from "../../fs/index.ts";

import { errorText, type Notices } from "./notices.ts";
import { messageText } from "./transcript-feed.ts";

const HISTORY_ENTRIES = 100;

export interface PromptHistoryEntry {
	session_id: string;
	ts: number;
	text: string;
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function readPromptHistory(path: string, signal?: AbortSignal): Promise<PromptHistoryEntry[]> {
	let bytes: Buffer;
	try {
		bytes = await withFileLock(path, () => readFile(path, { signal }), signal);
	} catch (error) {
		if (missing(error)) return [];
		throw error;
	}
	signal?.throwIfAborted();
	const entries: PromptHistoryEntry[] = [];
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let start = 0; start < bytes.length; ) {
		const newline = bytes.indexOf(10, start);
		const end = newline < 0 ? bytes.length : newline;
		const entry = parseEntry(bytes.subarray(start, end), decoder);
		if (entry) entries.push(entry);
		start = end + 1;
	}
	return entries;
}

function parseEntry(line: Buffer, decoder: TextDecoder): PromptHistoryEntry | undefined {
	try {
		const entry: unknown = JSON.parse(decoder.decode(line));
		if (
			isRecord(entry) &&
			typeof entry.session_id === "string" &&
			typeof entry.ts === "number" &&
			Number.isSafeInteger(entry.ts) &&
			entry.ts >= 0 &&
			typeof entry.text === "string" &&
			entry.text.trim()
		) {
			return { session_id: entry.session_id, ts: entry.ts, text: entry.text.trim() };
		}
	} catch (error) {
		// An invalid UTF-8 or JSON line may be left by an interrupted writer.
		if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error;
	}
}

async function readTail(file: FileHandle, size: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await file.read(buffer, offset, length - offset, size - length + offset);
		if (!bytesRead) throw new Error("Prompt history changed while locked");
		offset += bytesRead;
	}
	return buffer;
}

export async function appendPromptHistory(path: string, entry: PromptHistoryEntry, maxBytes: number): Promise<void> {
	const line = Buffer.from(`${JSON.stringify(entry)}\n`);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await withFileLock(path, async () => {
		const file = await open(path, "a+", 0o600);
		let replacement: Buffer | undefined;
		try {
			const { size, mode } = await file.stat();
			if (process.platform !== "win32" && (mode & 0o777) !== 0o600) await file.chmod(0o600);
			const separator = size && (await readTail(file, size, 1))[0] !== 10 ? "\n" : "";
			if (maxBytes > 0 && size + separator.length + line.length > maxBytes) {
				// One huge prompt must not push out all the others. Its session still holds it.
				if (line.length > maxBytes / 2) return;
				const keep = Math.floor(maxBytes * 0.8) - separator.length - line.length;
				// Include the preceding byte so a whole line at the cutoff can be kept.
				const tail = await readTail(file, size, Math.min(size, keep + 1));
				const newline = tail.indexOf(10);
				const start = tail.length === size ? 0 : newline < 0 ? tail.length : newline + 1;
				const retained = tail.subarray(start);
				replacement = Buffer.concat([retained, Buffer.from(retained.length ? separator : ""), line]);
			} else {
				await file.appendFile(separator ? Buffer.concat([Buffer.from(separator), line]) : line);
			}
		} finally {
			await file.close();
		}
		if (replacement) await writeFileAtomic(path, replacement, { preserveMode: true });
	});
}

export interface PromptHistoryHost {
	runtime: SessionRuntime;
	agentDir: string;
	signal: AbortSignal;
	editor(): EditorComponent;
	notices: Notices;
	changed(): void;
	reportHistoryError(error: Error): void;
}

export function createPromptHistory(host: PromptHistoryHost) {
	const { runtime } = host;
	const path = join(host.agentDir, "history.jsonl");
	const local: PromptHistoryEntry[] = [];
	let saved: PromptHistoryEntry[] = [];
	let journal: string[] = [];
	let persistence: HistorySettings["persistence"] | undefined;
	let loadController: AbortController | undefined;
	let loading = Promise.resolve();
	let writes = Promise.resolve();

	function* latest() {
		const id = runtime.sessionId;
		for (const entries of [local, saved]) {
			for (const { session_id, text } of entries) {
				if (session_id === id) yield text;
			}
		}
		yield* journal;
		for (const entries of [local, saved]) {
			for (const { session_id, text } of entries) {
				if (session_id !== id) yield text;
			}
		}
	}
	const populate = (editor: EditorComponent) => {
		const history = new Set<string>();
		for (const text of latest()) {
			history.add(text);
			if (history.size === HISTORY_ENTRIES) break;
		}
		const ordered = [...history].reverse();
		if (editor.setHistory) editor.setHistory(ordered);
		else for (const text of ordered) editor.addToHistory?.(text);
	};

	const load = () => {
		const next = runtime.settingsManager.getHistorySettings().persistence;
		if (persistence === next || host.signal.aborted) return loading;
		persistence = next;
		loadController?.abort();
		if (next === "none") {
			saved = [];
			populate(host.editor());
			return loading;
		}
		loadController = new AbortController();
		const signal = AbortSignal.any([host.signal, loadController.signal]);
		loading = writes.then(async () => {
			try {
				signal.throwIfAborted();
				const entries = await readPromptHistory(path, signal);
				if (signal.aborted) return;
				saved = entries.reverse();
				populate(host.editor());
			} catch (error) {
				if (!signal.aborted) {
					host.notices.show(`Unable to read prompt history: ${errorText(error)}`, "warning");
					host.changed();
				}
			}
		});
		return loading;
	};

	const loadSessionPrompts = () => {
		journal = [];
		for (const entry of runtime.sessionManager.getBranch().reverse()) {
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const text = messageText(entry.message.content).trim();
			if (text) journal.push(text);
			if (journal.length === HISTORY_ENTRIES) break;
		}
		populate(host.editor());
	};

	const record = (text: string, editor: EditorComponent) => {
		const entry = { session_id: runtime.sessionId, ts: Math.floor(Date.now() / 1000), text };
		const last = local[0];
		if (last?.text !== text || last.session_id !== entry.session_id) {
			local.unshift(entry);
			if (local.length > HISTORY_ENTRIES) local.pop();
			editor.addToHistory?.(text);
		}
		const { persistence, maxBytes } = runtime.settingsManager.getHistorySettings();
		if (persistence === "none") return;
		writes = writes
			.then(() => appendPromptHistory(path, entry, maxBytes))
			.catch((error: unknown) => {
				const message = `Unable to save prompt history: ${errorText(error)}`;
				if (host.signal.aborted) host.reportHistoryError(new Error(message, { cause: error }));
				else {
					host.notices.show(message, "warning");
					host.changed();
				}
			});
	};
	return { load, loadSessionPrompts, populate, record, flush: () => Promise.all([loading, writes]) };
}
