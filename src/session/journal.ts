import { constants } from "node:fs";
import { open, readFile, truncate } from "node:fs/promises";
import { decodeSession, encodeEntries, type OpenSessionFile, publishSession, validateEntry } from "./migrate.ts";
import { projectBranch, SessionProjectionError } from "./projection.ts";
import { deepFreeze, isConversationEntry, type SessionTree } from "./tree.ts";
import type { SessionEntry } from "./types.ts";

export function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class SessionJournal {
	readonly tree: SessionTree;
	readonly path: string | undefined;
	private readonly openFile: OpenSessionFile;
	private tail = Promise.resolve();
	private failure: { error: unknown; rollbackSize?: number } | undefined;
	private size: number | undefined;
	private separator: string;

	constructor(tree: SessionTree, path?: string, openFile: OpenSessionFile = open, size?: number, separator = "") {
		this.tree = tree;
		this.path = path;
		this.openFile = openFile;
		this.size = size;
		this.separator = separator;
	}

	static async open(
		path: string,
		openFile: OpenSessionFile = open,
		initializeEmpty?: () => SessionTree,
	): Promise<SessionJournal | undefined> {
		let bytes: Buffer;
		try {
			bytes = await readFile(path);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		if (bytes.length === 0) {
			if (!initializeEmpty) return undefined;
			const tree = initializeEmpty();
			const initial = encodeEntries([tree.header]);
			await publishSession(path, initial, true, openFile);
			return new SessionJournal(tree, path, openFile, Buffer.byteLength(initial));
		}

		const content = bytes.toString("utf8");
		const { tree, migrated } = decodeSession(content);
		if (migrated) {
			try {
				projectBranch(tree.getBranch());
			} catch (error) {
				if (error instanceof SessionProjectionError) throw tree.formatError(error.entryId, error.message, error);
				throw error;
			}
			const upgraded = encodeEntries([tree.header, ...tree.getEntries()]);
			await publishSession(path, upgraded, true, openFile);
			return new SessionJournal(tree, path, openFile, Buffer.byteLength(upgraded));
		}
		return new SessionJournal(tree, path, openFile, bytes.length, content.endsWith("\n") ? "" : "\n");
	}

	get hasFile(): boolean {
		return this.size !== undefined;
	}

	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		const next = this.tail.then(work);
		this.tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	append(
		entries: readonly SessionEntry[],
		validate?: (entries: readonly SessionEntry[]) => void,
		signal?: AbortSignal,
	): Promise<SessionEntry[]> {
		const staged = entries.slice();
		return this.enqueue(async () => {
			if (this.failure) throw this.failure.error;
			if (staged.length === 0) return [];

			const lines = staged.map((entry) => JSON.stringify(entry));
			const committed = lines.map((line, index) => {
				const value: unknown = JSON.parse(line);
				validateEntry(value, this.tree.count + index + 2);
				return deepFreeze(value);
			});
			this.tree.validate(committed);
			validate?.(committed);
			await this.write(committed, `${lines.join("\n")}\n`, signal);
			if (!this.hasFile) signal?.throwIfAborted();
			this.tree.commit(committed);
			return committed;
		});
	}

	/**
	 * Match pi's deferred creation: the first user or assistant message saves the header and
	 * all preceding entries. Setup, metadata, system messages, and custom entries alone stay
	 * in memory until then. Once the file exists, every entry is written before publication.
	 */
	private async write(entries: SessionEntry[], content: string, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const path = this.path;
		if (!path) return;
		if (this.size === undefined) {
			if (!this.tree.hasConversation && !entries.some(isConversationEntry)) return;
			await this.createFile(path, encodeEntries([this.tree.header, ...this.tree.getEntries()]) + content, signal);
			return;
		}

		const size = this.size;
		const bytes = this.separator + content;
		let writeStarted = false;
		try {
			const file = await this.openFile(path, constants.O_WRONLY | constants.O_APPEND);
			try {
				// A staged runtime may have loaded before the current owner finished writing.
				if ((await file.stat()).size !== size) throw new Error(`Session changed on disk: ${path}`);
				signal?.throwIfAborted();
				writeStarted = true;
				await file.writeFile(bytes, "utf8");
			} finally {
				await file.close();
			}
		} catch (error) {
			if (!writeStarted) {
				if (!signal?.aborted || error !== signal.reason) this.failure = { error };
				throw error;
			}
			this.failure = { error, rollbackSize: size };
			try {
				await truncate(path, size);
				this.failure = { error };
			} catch (rollbackError) {
				const combined = new AggregateError([error, rollbackError], `Could not roll back session append: ${path}`);
				this.failure = { error: combined, rollbackSize: size };
				throw combined;
			}
			throw error;
		}
		this.size += Buffer.byteLength(bytes);
		this.separator = "";
	}

	private async createFile(path: string, content: string, signal?: AbortSignal): Promise<void> {
		try {
			await publishSession(path, content, false, this.openFile, signal);
			this.size = Buffer.byteLength(content);
		} catch (error) {
			if (!signal?.aborted || error !== signal.reason) this.failure = { error };
			throw error;
		}
	}

	async flushCopy(force = false): Promise<void> {
		await this.enqueue(async () => {
			if (this.failure) throw this.failure.error;
			if (this.path && !this.hasFile && (force || this.tree.hasConversation)) {
				await this.createFile(this.path, encodeEntries([this.tree.header, ...this.tree.getEntries()]));
			}
		});
	}

	/** Appends queued before recovery still reject. A failed rollback is retried before unblocking. */
	recover(): Promise<void> {
		return this.enqueue(async () => {
			const size = this.failure?.rollbackSize;
			if (size !== undefined && this.path) await truncate(this.path, size);
			this.failure = undefined;
		});
	}
}
