import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { renameWithRetry } from "../fs/index.ts";
import { SessionFormatError, SessionTree } from "./tree.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "./types.ts";
import { hasCode } from "./writer-lock.ts";

export const CURRENT_SESSION_VERSION = 3;

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function finite(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value);
}

function isUsage(value: unknown): boolean {
	return (
		isRecord(value) &&
		["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((key) => finite(value[key])) &&
		(value.reasoning === undefined || finite(value.reasoning)) &&
		(value.cacheWrite1h === undefined || finite(value.cacheWrite1h)) &&
		isUsageCost(value.cost)
	);
}

function isUsageCost(value: unknown): boolean {
	return (
		isRecord(value) &&
		["input", "output", "cacheRead", "cacheWrite", "total"].every((key) => finite(value[key])) &&
		(value.totalFromProvider === undefined || typeof value.totalFromProvider === "boolean")
	);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isJsonObject(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const pending = Object.values(value);
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "number" && !finite(item)) return false;
		if (Array.isArray(item) || isRecord(item)) {
			for (const child of Object.values(item)) pending.push(child);
		}
	}
	return true;
}

function isNestedCall(value: unknown): boolean {
	return (
		isRecord(value) &&
		nonempty(value.id) &&
		nonempty(value.name) &&
		(value.status === "ok" || value.status === "error" || value.status === "unfinished") &&
		(value.arguments === undefined || isJsonObject(value.arguments)) &&
		(value.argumentsBytes === undefined || finite(value.argumentsBytes)) &&
		(value.durationMs === undefined || finite(value.durationMs)) &&
		optionalString(value.error)
	);
}

function isNestedCalls(value: unknown): boolean {
	return (
		isRecord(value) &&
		typeof value.complete === "boolean" &&
		Array.isArray(value.calls) &&
		value.calls.every(isNestedCall)
	);
}

function isContentBlock(value: unknown, kinds: readonly string[]): boolean {
	if (!isRecord(value) || typeof value.type !== "string" || !kinds.includes(value.type)) return false;
	switch (value.type) {
		case "text":
			return typeof value.text === "string" && optionalString(value.textSignature);
		case "image":
			return typeof value.data === "string" && nonempty(value.mimeType);
		case "thinking":
			return (
				typeof value.thinking === "string" &&
				optionalString(value.thinkingSignature) &&
				(value.redacted === undefined || typeof value.redacted === "boolean")
			);
		case "toolCall":
			return (
				nonempty(value.id) &&
				nonempty(value.name) &&
				isJsonObject(value.arguments) &&
				optionalString(value.thoughtSignature) &&
				optionalString(value.namespace) &&
				optionalString(value.argumentsError)
			);
		default:
			return false;
	}
}

function hasBlocks(value: unknown, kinds: readonly string[]): boolean {
	return Array.isArray(value) && value.every((block) => isContentBlock(block, kinds));
}

function isContent(value: unknown, kinds = ["text", "image"]): boolean {
	return typeof value === "string" || hasBlocks(value, kinds);
}

/** Pi wrote ISO timestamps. Interpret a missing timezone as UTC regardless of the host's locale. */
export function normalizeTimestamp(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(value)
	) {
		return undefined;
	}
	const withZone = !/[T ]/i.test(value)
		? `${value}T00:00:00Z`
		: /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
			? value
			: `${value}Z`;
	return Number.isFinite(Date.parse(withZone)) ? withZone : undefined;
}

function toolReference(value: unknown): value is RecordValue {
	return isRecord(value) && nonempty(value.name);
}

function isMessage(value: unknown): boolean {
	if (!isRecord(value) || !finite(value.timestamp)) return false;
	const content = value.content;
	switch (value.role) {
		case "system":
			return (
				isContent(content, ["text"]) &&
				(value.sections === undefined ||
					(isRecord(value.sections) &&
						Object.values(value.sections).every((section) => section === null || typeof section === "string"))) &&
				(value.toolsAdded === undefined ||
					(Array.isArray(value.toolsAdded) &&
						value.toolsAdded.every(
							(tool) => toolReference(tool) && typeof tool.description === "string" && isRecord(tool.parameters),
						))) &&
				(value.toolsRemoved === undefined ||
					(Array.isArray(value.toolsRemoved) && value.toolsRemoved.every(toolReference)))
			);
		case "user":
			return isContent(content);
		case "assistant":
			return (
				hasBlocks(content, ["text", "thinking", "toolCall"]) &&
				nonempty(value.api) &&
				nonempty(value.model) &&
				nonempty(value.provider) &&
				isUsage(value.usage) &&
				typeof value.stopReason === "string" &&
				["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"].includes(value.stopReason)
			);
		case "toolResult":
			return (
				hasBlocks(content, ["text", "image"]) &&
				nonempty(value.toolCallId) &&
				nonempty(value.toolName) &&
				typeof value.isError === "boolean" &&
				(value.usage === undefined || isUsage(value.usage)) &&
				(value.nestedCalls === undefined || isNestedCalls(value.nestedCalls))
			);
		case "custom":
			return typeof value.customType === "string" && isContent(content) && typeof value.display === "boolean";
		case "bashExecution":
			return (
				typeof value.command === "string" &&
				typeof value.output === "string" &&
				typeof value.cancelled === "boolean" &&
				typeof value.truncated === "boolean" &&
				(value.exitCode === undefined || finite(value.exitCode)) &&
				(value.excludeFromContext === undefined || typeof value.excludeFromContext === "boolean")
			);
		case "compactionSummary":
			return typeof value.summary === "string" && finite(value.tokensBefore);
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
		normalizeTimestamp(value.timestamp) === undefined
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
				isUsage(entry.usage) &&
				optionalString(entry.note)
			);
		case "compaction":
			return (
				typeof entry.summary === "string" &&
				typeof entry.firstKeptEntryId === "string" &&
				finite(entry.tokensBefore) &&
				(entry.usage === undefined || isUsage(entry.usage)) &&
				(entry.systemMessage === undefined ||
					(isRecord(entry.systemMessage) && entry.systemMessage.role === "system" && isMessage(entry.systemMessage)))
			);
		case "branch_summary":
			return (
				typeof entry.summary === "string" &&
				typeof entry.fromId === "string" &&
				(entry.usage === undefined || isUsage(entry.usage))
			);
		case "custom":
			return typeof entry.customType === "string";
		case "custom_message":
			return typeof entry.customType === "string" && isContent(entry.content) && typeof entry.display === "boolean";
		case "context_edit":
			return (
				typeof entry.targetId === "string" &&
				(entry.replacement === null ||
					(isRecord(entry.replacement) &&
						isContent(entry.replacement.content, ["text", "image", "thinking", "toolCall"])))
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
	const timestamp = isRecord(value) ? normalizeTimestamp(value.timestamp) : undefined;
	if (
		!isRecord(value) ||
		value.type !== "session" ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		timestamp === undefined ||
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
		timestamp,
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
		if (value.message.timestamp === undefined) {
			const timestamp = normalizeTimestamp(value.timestamp);
			if (timestamp) value.message.timestamp = Date.parse(timestamp);
		}
	}
	return value;
}

function normalizeSystemContent(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const key = value.type === "message" ? "message" : value.type === "compaction" ? "systemMessage" : undefined;
	if (key === undefined) return value;
	const message = value[key];
	return isRecord(message) && message.role === "system" && message.content == null
		? { ...value, [key]: { ...message, content: "" } }
		: value;
}

export function decodeSession(content: string): { tree: SessionTree; migrated: boolean } {
	const lines = content.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const header = parseSessionHeader(lines.shift() ?? "");
	const version = header.version ?? 1;
	// Stable even when the same v1 journal is loaded in independent processes.
	const ids = version === 1 ? lines.map((line, index) => (index + 1).toString(16).padStart(8, "0")) : [];
	const entries = lines.map((line, index) => {
		const value = normalizeSystemContent(migrateRecord(jsonLine(line, index + 2), version, index, ids));
		validateEntry(value, index + 2);
		return { ...value, timestamp: normalizeTimestamp(value.timestamp) ?? value.timestamp };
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
	stat(): Promise<Stats>;
	sync(): Promise<void>;
	close(): Promise<void>;
}>;

/** Publish a synced temporary file while the caller holds the destination writer lock. */
export async function publishSession(
	path: string,
	content: string,
	replace: boolean,
	assertHeld: () => Promise<void>,
	openFile: OpenSessionFile = open,
	signal?: AbortSignal,
): Promise<Stats> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await openFile(temporary, "wx", 0o600);
	try {
		let published: Stats;
		try {
			await file.writeFile(content, "utf8");
			await file.sync();
			published = await file.stat();
		} finally {
			await file.close();
		}
		await renameWithRetry(temporary, path, {
			signal,
			async beforeRename() {
				if (!replace) await requireMissingDestination(path);
				await assertHeld();
			},
		});
		return published;
	} catch (error) {
		try {
			await rm(temporary, { force: true });
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], `Could not remove temporary session file: ${temporary}`);
		}
		throw error;
	}
}

async function requireMissingDestination(path: string): Promise<void> {
	try {
		await lstat(path);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return;
		throw error;
	}
	throw Object.assign(new Error(`Session already exists: ${path}`), { code: "EEXIST" });
}
