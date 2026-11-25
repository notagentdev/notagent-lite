import { randomUUID } from "node:crypto";
import { link, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { SessionFormatError, SessionTree } from "./tree.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "./types.ts";

export const CURRENT_SESSION_VERSION = 3;

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContentBlock(value: unknown): boolean {
	if (!isRecord(value)) return false;
	switch (value.type) {
		case "text":
			return typeof value.text === "string";
		case "image":
			return typeof value.data === "string" && typeof value.mimeType === "string";
		case "thinking":
			return typeof value.thinking === "string";
		case "toolCall":
			return typeof value.id === "string" && typeof value.name === "string" && isRecord(value.arguments);
		default:
			return false;
	}
}

function isContent(value: unknown): boolean {
	return typeof value === "string" || (Array.isArray(value) && value.every(isContentBlock));
}

function isTimestamp(value: unknown): boolean {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isMessage(value: unknown): boolean {
	if (!isRecord(value) || typeof value.timestamp !== "number") return false;
	const content = value.content;
	switch (value.role) {
		case "system":
			return (
				(content == null || isContent(content)) &&
				(value.sections === undefined ||
					(isRecord(value.sections) &&
						Object.values(value.sections).every((section) => section === null || typeof section === "string"))) &&
				(value.toolsAdded === undefined || Array.isArray(value.toolsAdded)) &&
				(value.toolsRemoved === undefined || Array.isArray(value.toolsRemoved))
			);
		case "user":
			return content == null || isContent(content);
		case "assistant":
			return (
				(content == null || (Array.isArray(content) && content.every(isContentBlock))) &&
				typeof value.model === "string" &&
				typeof value.provider === "string"
			);
		case "toolResult":
			return (
				(content == null || (Array.isArray(content) && content.every(isContentBlock))) &&
				typeof value.toolCallId === "string"
			);
		case "custom":
			return typeof value.customType === "string" && isContent(content) && typeof value.display === "boolean";
		case "bashExecution":
			return typeof value.command === "string" && typeof value.output === "string";
		case "compactionSummary":
			return typeof value.summary === "string" && typeof value.tokensBefore === "number";
		case "branchSummary":
			return typeof value.summary === "string" && (value.fromId === null || typeof value.fromId === "string");
		default:
			return false;
	}
}

export function validateEntry(value: unknown, line: number): asserts value is SessionEntry {
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		!(value.parentId === null || typeof value.parentId === "string") ||
		!isTimestamp(value.timestamp)
	) {
		throw new SessionFormatError(line, "invalid entry ID, parent ID, or timestamp");
	}
	if (!hasEntryPayload(value)) throw new SessionFormatError(line, `invalid ${String(value.type)} entry`);
}

function hasEntryPayload(entry: RecordValue): boolean {
	switch (entry.type) {
		case "message":
			return isMessage(entry.message);
		case "model_change":
			return typeof entry.provider === "string" && typeof entry.modelId === "string";
		case "thinking_level_change":
			return typeof entry.thinkingLevel === "string";
		case "usage":
			return (
				typeof entry.kind === "string" &&
				typeof entry.provider === "string" &&
				typeof entry.model === "string" &&
				isRecord(entry.usage)
			);
		case "compaction":
			return (
				typeof entry.summary === "string" &&
				typeof entry.firstKeptEntryId === "string" &&
				typeof entry.tokensBefore === "number" &&
				(entry.systemMessage === undefined ||
					(isRecord(entry.systemMessage) && entry.systemMessage.role === "system" && isMessage(entry.systemMessage)))
			);
		case "branch_summary":
			return typeof entry.summary === "string" && typeof entry.fromId === "string";
		case "custom":
			return typeof entry.customType === "string";
		case "custom_message":
			return (
				typeof entry.customType === "string" &&
				(entry.content == null || isContent(entry.content)) &&
				typeof entry.display === "boolean"
			);
		case "context_edit":
			return (
				typeof entry.targetId === "string" &&
				(entry.replacement === null || (isRecord(entry.replacement) && isContent(entry.replacement.content)))
			);
		case "label":
			return typeof entry.targetId === "string" && (entry.label === undefined || typeof entry.label === "string");
		case "session_info":
			return entry.name === undefined || typeof entry.name === "string";
		default:
			return false;
	}
}

function jsonLine(line: string, index: number): unknown {
	try {
		return JSON.parse(line);
	} catch (error) {
		throw new SessionFormatError(index, "invalid JSON", error);
	}
}

export function parseSessionHeader(line: string): SessionHeader {
	const value = jsonLine(line, 1);
	if (
		!isRecord(value) ||
		value.type !== "session" ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		!isTimestamp(value.timestamp) ||
		typeof value.timestamp !== "string" ||
		(value.cwd !== undefined && typeof value.cwd !== "string") ||
		(value.parentSession !== undefined && typeof value.parentSession !== "string")
	) {
		throw new SessionFormatError(1, "invalid session header");
	}
	const version = value.version === undefined ? 1 : value.version;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > CURRENT_SESSION_VERSION) {
		throw new SessionFormatError(1, `unsupported session version ${String(version)}`);
	}
	return {
		...value,
		type: "session",
		version,
		id: value.id,
		timestamp: value.timestamp,
		cwd: typeof value.cwd === "string" ? value.cwd : "",
		...(value.parentSession === undefined ? {} : { parentSession: value.parentSession }),
	};
}

function migrateRecord(value: unknown, version: number, index: number, ids: string[]): unknown {
	if (!isRecord(value)) return value;
	if (version === 1) {
		value.id = ids[index];
		value.parentId = ids[index - 1] ?? null;
		if (value.type === "compaction" && typeof value.firstKeptEntryIndex === "number") {
			const firstKeptIndex = value.firstKeptEntryIndex - 1; // v1 indices include the header.
			if (!Number.isInteger(firstKeptIndex) || firstKeptIndex < 0 || firstKeptIndex > index) {
				throw new SessionFormatError(index + 2, "invalid legacy compaction anchor");
			}
			value.firstKeptEntryId = ids[firstKeptIndex];
			delete value.firstKeptEntryIndex;
		}
	}
	if (version < 3 && value.type === "message" && isRecord(value.message)) {
		if (value.message.role === "hookMessage") {
			value.message.role = "custom";
			value.message.customType ??= typeof value.message.hookName === "string" ? value.message.hookName : "hookMessage";
			value.message.display ??= true;
		}
		if (value.message.timestamp === undefined && typeof value.timestamp === "string") {
			value.message.timestamp = Date.parse(value.timestamp);
		}
	}
	return value;
}

export function decodeSession(content: string): { tree: SessionTree; migrated: boolean } {
	const lines = content.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const header = parseSessionHeader(lines.shift() ?? "");
	const version = header.version ?? 1;
	// Stable even when the same v1 journal is loaded in independent processes.
	const ids = version === 1 ? lines.map((line, index) => (index + 1).toString(16).padStart(8, "0")) : [];
	const entries = lines.map((line, index) => {
		const value = migrateRecord(jsonLine(line, index + 2), version, index, ids);
		validateEntry(value, index + 2);
		return value;
	});
	return {
		tree: new SessionTree({ ...header, version: CURRENT_SESSION_VERSION }, entries),
		migrated: version < CURRENT_SESSION_VERSION,
	};
}

export function parseSessionEntries(content: string): FileEntry[] {
	const { tree } = decodeSession(content);
	return [tree.header, ...tree.getEntries()];
}

export function encodeEntries(entries: readonly FileEntry[]): string {
	return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

export type OpenSessionFile = (
	path: string,
	flags: string | number,
	mode?: number,
) => Promise<{
	writeFile(content: string, encoding: BufferEncoding): Promise<void>;
	stat(): Promise<{ size: number }>;
	sync(): Promise<void>;
	close(): Promise<void>;
}>;

/** Publish a complete file in the destination directory. Link makes first publication exclusive. */
export async function publishSession(
	path: string,
	content: string,
	replace: boolean,
	openFile: OpenSessionFile = open,
	signal?: AbortSignal,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await openFile(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(content, "utf8");
			await file.sync();
		} finally {
			await file.close();
		}
		signal?.throwIfAborted();
		if (replace) {
			await rename(temporary, path);
			return;
		}
		await link(temporary, path);
	} catch (error) {
		try {
			await rm(temporary, { force: true });
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], `Could not remove temporary session file: ${temporary}`);
		}
		throw error;
	}
	// The destination is already committed. Failure to remove its extra link cannot undo it.
	try {
		await rm(temporary);
	} catch (error) {
		process.emitWarning(`Could not remove temporary session file ${temporary}: ${String(error)}`);
	}
}
