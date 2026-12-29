import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { SessionProjectionError } from "./errors.ts";
import {
	decodeSession,
	encodeEntries,
	normalizeTimestamp,
	type OpenSessionFile,
	publishSession,
	validateEntry,
} from "./migrate.ts";
import type { BranchChange } from "./pairing.ts";
import { checkBranchSummarySource, validateBranch } from "./structure.ts";
import { readJournalBytes } from "./torn-tail.ts";
import { deepFreeze, isConversationEntry, type SessionTree } from "./tree.ts";
import type { PendingToolCall, SessionEntry, SessionTailRecovery } from "./types.ts";
import { acquireWriter, canonicalJournalPath, hasCode } from "./writer-lock.ts";

type Writer = Awaited<ReturnType<typeof acquireWriter>>;

function sameFile(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

export function isMissing(error: unknown): boolean {
	return hasCode(error, "ENOENT");
}

/** Read a stable prefix for previews without taking ownership or repairing the source file. */
export async function readSession(path: string, signal?: AbortSignal): Promise<SessionTree | undefined> {
	try {
		const bytes = await readFile(path, { signal });
		return bytes.length ? decodeSession(readJournalBytes(bytes).content).tree : undefined;
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

export class SessionJournal {
	readonly tree: SessionTree;
	readonly path: string | undefined;
	private readonly openFile: OpenSessionFile;
	private tail = Promise.resolve();
	private failed: { error: unknown; rollbackSize?: number } | undefined;
	private disk: Stats | undefined;
	private readonly prefix = createHash("sha256");
	private separator: string;

	private writer?: Writer;
	private closing?: Promise<void>;
	private validation?: { leaf: string | null; branch: ReturnType<typeof validateBranch> };
	private tailRecovery?: SessionTailRecovery;

	constructor(tree: SessionTree, path?: string, openFile: OpenSessionFile = open) {
		this.tree = tree;
		this.path = path;
		this.openFile = openFile;
		this.separator = "";
	}

	static async open(
		path: string,
		openFile: OpenSessionFile = open,
		initializeEmpty?: () => SessionTree,
	): Promise<SessionJournal | undefined> {
		try {
			await stat(path);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		const writer = await acquireWriter(path);
		try {
			const initial = await stat(writer.target);
			const bytes = await readFile(writer.target);
			if (bytes.length === 0 && !initializeEmpty) {
				await writer.release();
				return undefined;
			}
			const { content, keptBytes, line } = readJournalBytes(bytes);
			const decoded =
				initializeEmpty && bytes.length === 0 ? { tree: initializeEmpty(), migrated: true } : decodeSession(content);
			const journal = new SessionJournal(decoded.tree, path, openFile);
			// A zero-filled suffix can indicate storage corruption. Preserve the exact bytes before any repair.
			let backupPath: string | undefined;
			if (line !== undefined && bytes.at(-1) === 0) {
				await writer.assertHeld();
				backupPath = `${writer.target}.${randomUUID()}.bak`;
				await writeFile(backupPath, bytes, { flag: "wx", mode: 0o600, flush: true });
			}
			if (decoded.migrated) {
				const upgraded = encodeEntries([decoded.tree.header, ...decoded.tree.getEntries()]);
				journal.disk = await publishSession(writer.target, upgraded, true, writer.assertHeld, openFile);
				journal.prefix.update(upgraded);
			} else {
				if (line !== undefined) {
					await writer.assertHeld();
					await truncate(writer.target, keptBytes);
				}
				journal.disk = line === undefined ? initial : await stat(writer.target);
				journal.prefix.update(bytes.subarray(0, keptBytes));
				journal.separator = content.endsWith("\n") ? "" : "\n";
			}
			if (line !== undefined)
				journal.tailRecovery = { bytesRemoved: bytes.length - keptBytes, line, ...(backupPath ? { backupPath } : {}) };
			journal.writer = writer;
			return journal;
		} catch (error) {
			return releaseAfterError(writer, error);
		}
	}

	/** Only retry after a clean failure. A failed rollback still requires explicit recovery. */
	get retryableFailure(): object | undefined {
		return this.failed?.rollbackSize === undefined ? this.failed : undefined;
	}

	get recovery(): SessionTailRecovery | undefined {
		return this.tailRecovery && { ...this.tailRecovery };
	}

	async ownsPath(path: string): Promise<boolean> {
		if (this.path === path) return true;
		if (!this.writer) return false;
		try {
			return this.writer.target === (await canonicalJournalPath(path));
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	close(): Promise<void> {
		this.closing ??= this.enqueue(async () => {
			await this.writer?.release();
			this.writer = undefined;
		});
		return this.closing;
	}

	private requireOpen(): void {
		if (this.closing) throw new Error("Session journal is closed");
	}

	private branchValidation() {
		const leaf = this.tree.leafId;
		if (!this.validation || this.validation.leaf !== leaf) {
			this.validation = { leaf, branch: validateBranch(this.tree.getBranch()) };
		}
		return this.validation.branch;
	}

	pendingToolCalls(options?: { activeOnly: boolean }): readonly PendingToolCall[] {
		return this.branchValidation().pending(options?.activeOnly);
	}

	private validateBatch(entries: readonly SessionEntry[], changes: BranchChange[]) {
		const staged = new Map<string, SessionEntry>();
		let parentId = this.tree.leafId;
		let branch = this.branchValidation();
		const pathTo = (id: string | null): SessionEntry[] => {
			const suffix: SessionEntry[] = [];
			while (id !== null) {
				const stagedEntry = staged.get(id);
				if (!stagedEntry) break;
				suffix.push(stagedEntry);
				id = stagedEntry.parentId;
			}
			return [...this.tree.getBranch(id), ...suffix.reverse()];
		};
		for (const entry of entries) {
			if (entry.type === "label" && !staged.has(entry.targetId) && !this.tree.getEntry(entry.targetId)) {
				throw new SessionProjectionError(entry.id, `invalid label target ${entry.targetId}`);
			}
			if (entry.type === "branch_summary") {
				if (staged.has(entry.fromId) || this.tree.getEntry(entry.fromId)) {
					checkBranchSummarySource(entry, entry.fromId === parentId ? branch : validateBranch(pathTo(entry.fromId)));
				} else if (entry.fromId !== "root") {
					throw new SessionProjectionError(entry.id, `invalid branch summary source ${entry.fromId}`);
				}
			}
			if (entry.parentId !== parentId) branch = validateBranch(pathTo(entry.parentId));
			changes.push(branch.enter(entry, true));
			staged.set(entry.id, entry);
			parentId = entry.id;
		}
		return { leaf: parentId, branch };
	}

	get hasFile(): boolean {
		return this.disk !== undefined;
	}

	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		const next = this.tail.then(work);
		this.tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/**
	 * Capture the supplied payload immediately. A steady-state append resolves once its bytes have
	 * been handed to the operating system. It does not call fsync. First publication syncs its temporary file.
	 */
	async append(
		entries: readonly SessionEntry[],
		validate?: (entries: readonly SessionEntry[]) => void,
		signal?: AbortSignal,
	): Promise<SessionEntry[]> {
		this.requireOpen();
		const lines = entries.map((entry) =>
			JSON.stringify({ ...entry, timestamp: normalizeTimestamp(entry.timestamp) ?? entry.timestamp }),
		);
		return this.enqueue(async () => {
			if (this.failed) throw this.failed.error;
			if (lines.length === 0) return [];

			const committed = lines.map((line, index) => {
				const value: unknown = JSON.parse(line);
				validateEntry(value, this.tree.count + index + 2);
				return deepFreeze(value);
			});
			this.tree.validate(committed);
			const changes: BranchChange[] = [];
			let staged: ReturnType<SessionJournal["validateBatch"]>;
			try {
				staged = this.validateBatch(committed, changes);
				validate?.(committed);
			} finally {
				for (const change of changes.toReversed()) change.undo();
			}
			await this.write(committed, `${lines.join("\n")}\n`, signal);
			if (!this.hasFile) signal?.throwIfAborted();
			for (const change of changes) change.redo();
			this.validation = staged;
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
		if (this.disk === undefined) {
			if (!this.tree.hasConversation && !entries.some(isConversationEntry)) return;
			await this.createFile(path, encodeEntries([this.tree.header, ...this.tree.getEntries()]) + content, signal);
			return;
		}

		const writer = this.writer;
		if (!writer) throw new Error(`No writer lock for session: ${path}`);
		const { size } = this.disk;
		const bytes = this.separator + content;
		let writeStarted = false;
		try {
			const file = await this.openFile(writer.target, constants.O_WRONLY | constants.O_APPEND);
			try {
				const current = await file.stat();
				if (current.size !== size) throw new Error(`Session changed on disk: ${path}`);
				// Recheck the committed prefix only on external changes. A byte-identical restore is safe.
				if (
					!sameFile(this.disk, current) ||
					this.disk.mtimeMs !== current.mtimeMs ||
					this.disk.ctimeMs !== current.ctimeMs
				) {
					const actual = createHash("sha256")
						.update(await readFile(writer.target, { signal }))
						.digest();
					if (!actual.equals(this.prefix.copy().digest())) throw new Error(`Session changed on disk: ${path}`);
					this.disk = current;
				}
				await writer.assertHeld();
				signal?.throwIfAborted();
				writeStarted = true;
				await file.writeFile(bytes, "utf8");
			} finally {
				await file.close();
			}
			await writer.assertHeld();
			const written = await stat(writer.target);
			if (!sameFile(this.disk, written) || written.size !== size + Buffer.byteLength(bytes)) {
				writeStarted = false; // Never truncate a replacement or another writer's records.
				throw new Error(`Session changed on disk: ${path}`);
			}
			this.disk = written;
		} catch (error) {
			if (!writeStarted) {
				if (!signal?.aborted || error !== signal.reason) this.failed = { error };
				throw error;
			}
			this.failed = { error, rollbackSize: size };
			try {
				await writer.assertHeld();
				await this.rollback(writer.target, size);
				this.failed = { error };
			} catch (rollbackError) {
				const combined = new AggregateError([error, rollbackError], `Could not roll back session append: ${path}`);
				this.failed = { error: combined, rollbackSize: size };
				throw combined;
			}
			throw error;
		}
		this.prefix.update(bytes);
		this.separator = "";
	}

	private async rollback(target: string, size: number): Promise<void> {
		const file = await open(target, constants.O_WRONLY);
		try {
			if (!this.disk || !sameFile(this.disk, await file.stat())) throw new Error(`Session changed on disk: ${target}`);
			await file.truncate(size);
			this.disk = await file.stat();
		} finally {
			await file.close();
		}
	}

	private async createFile(path: string, content: string, signal?: AbortSignal): Promise<void> {
		let writer: Writer | undefined;
		try {
			writer = await acquireWriter(path);
			this.disk = await publishSession(writer.target, content, false, writer.assertHeld, this.openFile, signal);
			this.writer = writer;
			this.prefix.update(content);
		} catch (error) {
			if (!signal?.aborted || error !== signal.reason) this.failed = { error };
			if (writer) await releaseAfterError(writer, error);
			throw error;
		}
	}

	async flushCopy(force = false): Promise<void> {
		this.requireOpen();
		await this.enqueue(async () => {
			if (this.failed) throw this.failed.error;
			if (this.path && !this.hasFile && (force || this.tree.hasConversation)) {
				await this.createFile(this.path, encodeEntries([this.tree.header, ...this.tree.getEntries()]));
			}
		});
	}

	/** Appends queued before recovery still reject. A failed rollback is retried before unblocking. */
	async recover(): Promise<void> {
		this.requireOpen();
		return this.enqueue(async () => {
			const size = this.failed?.rollbackSize;
			if (size !== undefined && this.writer) {
				await this.writer.assertHeld();
				await this.rollback(this.writer.target, size);
			}
			this.failed = undefined;
		});
	}
}

async function releaseAfterError(writer: Writer, error: unknown): Promise<never> {
	try {
		await writer.release();
	} catch (releaseError) {
		throw new AggregateError([error, releaseError], `Could not release session writer lock: ${writer.target}`);
	}
	throw error;
}
