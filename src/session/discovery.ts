import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isMissing, readSession } from "./journal.ts";
import { parseSessionHeader } from "./migrate.ts";
import { SessionFormatError } from "./tree.ts";
import type { SessionHeader, SessionInfo, SessionListProgress } from "./types.ts";
import { hasCode } from "./writer-lock.ts";

export function getSessionsDir(
	agentDir = process.env.NOTAGENT_LITE_AGENT_DIR || join(homedir(), ".notagent-lite", "agent"),
): string {
	const directory = /^~(?:[/\\]|$)/.test(agentDir) ? join(homedir(), agentDir.slice(1)) : agentDir;
	return resolve(directory, "sessions");
}

export function getDefaultSessionDir(cwd: string, agentDir?: string): string {
	const encoded = resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-");
	return join(getSessionsDir(agentDir), `--${encoded}--`);
}

export function pathsEqual(first: string, second: string): boolean {
	const a = resolve(first);
	const b = resolve(second);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function matchesCwd(header: Pick<SessionHeader, "cwd">, cwd?: string): boolean {
	return cwd === undefined || (Boolean(header.cwd) && pathsEqual(header.cwd, cwd));
}

const UNREADABLE = ["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EACCES", "EPERM"];

/** One file or directory that cannot be read must not hide the other sessions. */
function isUnusable(error: unknown, path: string, skipped?: string[]): boolean {
	if (!(error instanceof SessionFormatError) && !UNREADABLE.some((code) => hasCode(error, code))) return false;
	if (!isMissing(error)) skipped?.push(path);
	return true;
}

async function sessionFiles(directory: string): Promise<string[]> {
	try {
		return (await readdir(directory, { withFileTypes: true }))
			.filter((item) => (item.isFile() || item.isSymbolicLink()) && item.name.endsWith(".jsonl"))
			.map((item) => join(directory, item.name));
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
}

async function readHeader(path: string, skipped?: string[]): Promise<SessionHeader | undefined> {
	try {
		const file = await open(path, "r");
		try {
			const chunks: Buffer[] = [];
			while (true) {
				const buffer = Buffer.alloc(4096);
				const { bytesRead } = await file.read(buffer);
				if (bytesRead === 0) break;
				const chunk = buffer.subarray(0, bytesRead);
				const newline = chunk.indexOf(10);
				chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
				if (newline !== -1) break;
			}
			return chunks.length === 0 ? undefined : parseSessionHeader(Buffer.concat(chunks).toString("utf8"));
		} finally {
			await file.close();
		}
	} catch (error) {
		if (isUnusable(error, path, skipped)) return undefined;
		throw error;
	}
}

export async function findMostRecentSession(sessionDir: string, cwd: string): Promise<string | null> {
	const files = await sessionFiles(sessionDir);
	const candidates: { path: string; modified: number }[] = [];
	for (const path of files) {
		try {
			candidates.push({ path, modified: (await stat(path)).mtimeMs });
		} catch (error) {
			if (!isUnusable(error, path)) throw error;
		}
	}
	candidates.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
	for (const { path } of candidates) {
		const header = await readHeader(path);
		if (header && matchesCwd(header, cwd)) return path;
	}
	return null;
}

export async function findSessionById(sessionDir: string, id: string, cwd: string): Promise<string | undefined> {
	for (const path of await sessionFiles(sessionDir)) {
		const header = await readHeader(path);
		if (header?.id === id && matchesCwd(header, cwd)) return path;
	}
}

async function describeSession(
	path: string,
	cwd?: string,
	signal?: AbortSignal,
	skipped?: string[],
): Promise<SessionInfo | undefined> {
	try {
		if (cwd !== undefined) {
			const candidate = await readHeader(path, skipped);
			if (!candidate || !matchesCwd(candidate, cwd)) return undefined;
		}
		const tree = await readSession(path, signal);
		if (!tree || !matchesCwd(tree.header, cwd)) return undefined;
		const { header } = tree;
		let messageCount = 0;
		let firstMessage: string | undefined;
		let activity = 0;
		const text: string[] = [];
		for (const entry of tree.getEntries()) {
			if (entry.type !== "message") continue;
			messageCount++;
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") continue;
			activity = Math.max(activity, message.timestamp);
			const content =
				typeof message.content === "string"
					? message.content
					: message.content?.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
			if (!content) continue;
			text.push(content);
			if (message.role === "user") firstMessage ??= content;
		}
		const created = new Date(header.timestamp);
		return {
			path,
			id: header.id,
			cwd: header.cwd,
			name: tree.name,
			parentSessionPath: header.parentSession,
			created,
			modified: activity > 0 ? new Date(activity) : created,
			messageCount,
			firstMessage: firstMessage ?? "(no messages)",
			allMessagesText: text.join(" "),
		};
	} catch (error) {
		signal?.throwIfAborted();
		if (isUnusable(error, path, skipped)) return undefined;
		throw error;
	}
}

async function projectSessionFiles(skipped: string[]): Promise<string[]> {
	const root = getSessionsDir();
	const files: string[] = [];
	try {
		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				try {
					for (const file of await sessionFiles(join(root, entry.name))) files.push(file);
				} catch (error) {
					if (!isUnusable(error, join(root, entry.name), skipped)) throw error;
				}
			}
		}
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
	return files;
}

function sortSessions(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime() || b.path.localeCompare(a.path));
}

export async function listSessions(
	directory: string | undefined,
	progress?: SessionListProgress,
	signal?: AbortSignal,
	cwd?: string,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	const skipped: string[] = [];
	const files = directory === undefined ? await projectSessionFiles(skipped) : await sessionFiles(directory);
	signal?.throwIfAborted();
	const sessions: SessionInfo[] = [];
	const concurrency = 8;
	for (let offset = 0; offset < files.length; offset += concurrency) {
		signal?.throwIfAborted();
		const batch = files.slice(offset, offset + concurrency);
		for (const info of await Promise.all(batch.map((path) => describeSession(path, cwd, signal, skipped)))) {
			if (info) sessions.push(info);
		}
		signal?.throwIfAborted();
		const loaded = offset + batch.length;
		if (loaded < files.length) progress?.(loaded, files.length, undefined);
	}
	sortSessions(sessions);
	if (skipped.length) progress?.(files.length, files.length, sessions.slice(), skipped.sort());
	else if (files.length) progress?.(files.length, files.length, sessions.slice());
	return sessions;
}
