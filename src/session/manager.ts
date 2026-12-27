import { dirname, join, resolve } from "node:path";
import type { ImageContent, Message, SystemMessage, TextContent, Tool, Usage } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, uuidv7 } from "@earendil-works/pi-ai";
import { ProjectionCache } from "./cache.ts";
import { findMostRecentSession, findSessionById, getDefaultSessionDir, listSessions, pathsEqual } from "./discovery.ts";
import { SessionProjectionError } from "./errors.ts";
import { readSession, SessionJournal } from "./journal.ts";
import { CURRENT_SESSION_VERSION, decodeSession, encodeEntries } from "./migrate.ts";
import { type ProjectionReplacement, projectBranch } from "./projection.ts";
import type { SystemState } from "./system-state.ts";
import { SessionTree } from "./tree.ts";
import type {
	BashExecutionMessage,
	ContextEditEntry,
	CustomMessage,
	FileEntry,
	NewSessionOptions,
	PendingToolCall,
	SessionContext,
	SessionEntry,
	SessionHeader,
	SessionInfo,
	SessionListProgress,
	SessionManager as SessionManagerContract,
	SessionProjection,
	SessionProjectionView,
	SessionTailRecovery,
	UsageEntry,
} from "./types.ts";

type WithoutEntryMetadata<Entry> = Entry extends SessionEntry ? Omit<Entry, "id" | "parentId" | "timestamp"> : never;
type EntryInput = WithoutEntryMetadata<SessionEntry>;

function snapshot<T>(input: T): T {
	return JSON.parse(JSON.stringify(input));
}

function newHeader(cwd: string, options?: NewSessionOptions): SessionHeader {
	const id = options?.id ?? uuidv7();
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session ID must start and end with an alphanumeric character and contain only letters, digits, dots, hyphens, and underscores",
		);
	}
	return {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: new Date().toISOString(),
		cwd,
		...(options?.parentSession !== undefined ? { parentSession: options.parentSession } : {}),
	};
}

function newFile(directory: string, header: SessionHeader): string {
	return join(directory, `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
}

function needsRebuild(entry: SessionEntry): boolean {
	return entry.type === "compaction" || entry.type === "context_edit";
}

function loadProjection(tree: SessionTree): ProjectionCache {
	try {
		return new ProjectionCache(projectBranch(tree.getBranch()));
	} catch (error) {
		if (error instanceof SessionProjectionError) throw tree.formatError(error.entryId, error.message, error);
		throw error;
	}
}

export class SessionManager implements SessionManagerContract {
	private journal: SessionJournal;
	private cache: ProjectionCache | undefined;
	private overlay: { key: string; projection: ProjectionCache; hasSyntheticToolMessages: boolean } | undefined;
	private readonly cwd: string;
	private readonly directory: string | undefined;
	private tail = Promise.resolve();
	private pending = 0;
	private closing?: Promise<void>;

	private constructor(cwd: string, directory?: string, journal?: SessionJournal, options?: NewSessionOptions) {
		this.cwd = resolve(cwd);
		this.directory = directory;
		this.journal = journal ?? this.makeJournal(options);
		this.cache = journal ? loadProjection(journal.tree) : undefined;
	}

	private get tree(): SessionTree {
		return this.journal.tree;
	}

	private makeJournal(options?: NewSessionOptions, path?: string): SessionJournal {
		const header = newHeader(this.cwd, options);
		return new SessionJournal(
			new SessionTree(header),
			path ?? (this.directory ? newFile(this.directory, header) : undefined),
		);
	}

	private replace(journal: SessionJournal, cache?: ProjectionCache): void {
		this.journal = journal;
		this.cache = cache;
		this.overlay = undefined;
	}

	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		if (this.closing) return Promise.reject(new Error("Session manager is closed"));
		this.pending++;
		const result = this.tail.then(work).finally(() => {
			this.pending--;
		});
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/**
	 * A failed append rejects the writes that already waited behind it, because they build on it. A write that is
	 * requested later tries the file again.
	 */
	private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
		const { retryableFailure } = this.journal;
		return this.enqueue(async () => {
			if (retryableFailure && this.journal.retryableFailure === retryableFailure) await this.journal.recover();
			return work();
		});
	}

	private requireIdle(): void {
		if (this.closing) throw new Error("Session manager is closed");
		if (this.pending > 0) throw new Error("Session operation requires all queued writes to settle");
	}

	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		return new SessionManager(cwd, sessionDir ? resolve(sessionDir) : getDefaultSessionDir(cwd), undefined, options);
	}

	static async open(path: string, sessionDir?: string, cwdOverride?: string): Promise<SessionManager> {
		const file = resolve(path);
		const cwd = cwdOverride ?? process.cwd();
		const journal = await SessionJournal.open(file, undefined, () => new SessionTree(newHeader(resolve(cwd))));
		try {
			const manager = new SessionManager(
				cwdOverride ?? (journal?.tree.header.cwd || cwd),
				sessionDir ? resolve(sessionDir) : dirname(file),
				journal,
			);
			if (!journal) manager.replace(manager.makeJournal(undefined, file));
			return manager;
		} catch (error) {
			await journal?.close();
			throw error;
		}
	}

	static async preview(path: string): Promise<FileEntry[] | undefined> {
		const tree = await readSession(resolve(path));
		return tree && [tree.header, ...tree.getEntries()];
	}

	static async continueRecent(cwd: string, sessionDir?: string): Promise<SessionManager> {
		const directory = sessionDir ? resolve(sessionDir) : getDefaultSessionDir(cwd);
		const recent = await findMostRecentSession(directory, cwd);
		return recent ? SessionManager.open(recent, directory, cwd) : SessionManager.create(cwd, directory);
	}

	static inMemory(cwd = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		if (!entries?.length) return new SessionManager(cwd, undefined, undefined, options);
		const fileEntries = entries[0]?.type === "session" ? entries : [newHeader(resolve(cwd), options), ...entries];
		const { tree } = decodeSession(encodeEntries(fileEntries));
		return new SessionManager(cwd, undefined, new SessionJournal(tree));
	}

	static async forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): Promise<SessionManager> {
		const source = resolve(sourcePath);
		const tree = await readSession(source);
		if (!tree) throw new Error(`No session journal at ${source}`);
		const directory = sessionDir ? resolve(sessionDir) : getDefaultSessionDir(targetCwd);
		const header = newHeader(resolve(targetCwd), { ...options, parentSession: source });
		const journal = new SessionJournal(new SessionTree(header, tree.getEntries()), newFile(directory, header));
		const manager = new SessionManager(targetCwd, directory, journal);
		await journal.flushCopy(true);
		return manager;
	}

	static findById(cwd: string, id: string, sessionDir?: string): Promise<string | undefined> {
		const directory = sessionDir ? resolve(sessionDir) : getDefaultSessionDir(cwd);
		return findSessionById(directory, id, cwd);
	}

	static list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const directory = sessionDir ? resolve(sessionDir) : getDefaultSessionDir(cwd);
		return listSessions(directory, onProgress, signal, cwd);
	}

	static listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static listAll(sessionDir?: string, onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static listAll(
		directoryOrProgress?: string | SessionListProgress,
		progressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const directory = typeof directoryOrProgress === "string" ? resolve(directoryOrProgress) : undefined;
		const progress =
			typeof directoryOrProgress === "function"
				? directoryOrProgress
				: typeof progressOrSignal === "function"
					? progressOrSignal
					: undefined;
		const abort = typeof progressOrSignal === "function" ? signal : (progressOrSignal ?? signal);
		return listSessions(directory, progress, abort);
	}

	static async forkBranchFrom(
		sourcePath: string,
		leafId: string,
		targetCwd: string,
		sessionDir?: string,
	): Promise<SessionManager> {
		const source = resolve(sourcePath);
		const tree = await readSession(source);
		if (!tree) throw new Error(`No session journal at ${source}`);
		const directory = sessionDir ? resolve(sessionDir) : getDefaultSessionDir(targetCwd);
		return SessionManager.copyBranch(tree, leafId, targetCwd, directory, source);
	}

	private static async copyBranch(
		tree: SessionTree,
		leafId: string,
		cwd: string,
		directory: string | undefined,
		source: string | undefined,
	): Promise<SessionManager> {
		const header = newHeader(resolve(cwd), { parentSession: source });
		const path = directory ? newFile(directory, header) : undefined;
		const journal = new SessionJournal(new SessionTree(header, tree.extractBranch(leafId)), path);
		const manager = new SessionManager(cwd, directory, journal);
		await journal.flushCopy();
		return manager;
	}

	private stageBranch(leafId: string): Promise<SessionManager> {
		return SessionManager.copyBranch(this.tree, leafId, this.cwd, this.directory, this.getSessionFile());
	}

	/** Extract one branch into a separate manager while keeping this session open. */
	forkBranch(leafId: string): Promise<SessionManager> {
		return this.enqueue(() => this.stageBranch(leafId));
	}

	setSessionFile(path: string): Promise<void> {
		const file = resolve(path);
		return this.enqueue(async () => {
			if (await this.journal.ownsPath(file)) return;
			const journal = await SessionJournal.open(file, undefined, () => new SessionTree(newHeader(this.cwd)));
			try {
				const cache = journal && loadProjection(journal.tree);
				await this.journal.close();
				this.replace(journal ?? this.makeJournal(undefined, file), cache);
			} catch (error) {
				await journal?.close();
				throw error;
			}
		});
	}

	async newSession(options?: NewSessionOptions): Promise<string | undefined> {
		this.requireIdle();
		const next = this.makeJournal(options);
		return this.enqueue(async () => {
			await this.journal.close();
			this.replace(next);
			return this.getSessionFile();
		});
	}

	close(): Promise<void> {
		this.closing ??= this.enqueue(() => this.journal.close());
		return this.closing;
	}

	getTailRecovery(): SessionTailRecovery | undefined {
		return this.journal.recovery;
	}

	pendingToolCalls(options?: { activeOnly: boolean }): readonly PendingToolCall[] {
		return this.journal.pendingToolCalls(options);
	}

	recover(): Promise<void> {
		return this.enqueue(() => this.journal.recover());
	}

	isPersisted(): boolean {
		return this.getSessionFile() !== undefined;
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.directory ?? "";
	}

	usesDefaultSessionDir(): boolean {
		return this.directory !== undefined && pathsEqual(this.directory, getDefaultSessionDir(this.cwd));
	}

	getSessionId(): string {
		return this.tree.header.id;
	}

	getSessionFile(): string | undefined {
		return this.journal.path;
	}

	private activeCache(): ProjectionCache {
		this.cache ??= new ProjectionCache(projectBranch(this.tree.getBranch()));
		return this.cache;
	}

	private async commit(entry: SessionEntry, signal?: AbortSignal): Promise<SessionEntry> {
		let rebuilt: SessionProjection | undefined;
		const [committed] = await this.journal.append(
			[entry],
			([candidate]) => {
				if (!candidate) throw new Error("Missing session entry");
				if (needsRebuild(candidate) || candidate.parentId !== this.tree.leafId) {
					rebuilt = projectBranch([...this.tree.getBranch(candidate.parentId), candidate]);
				}
			},
			signal,
		);
		if (!committed) throw new Error("Missing committed session entry");
		if (rebuilt) {
			this.cache = new ProjectionCache(rebuilt);
			this.overlay = undefined;
		} else {
			this.cache?.append(committed);
			this.extendOverlay(committed);
		}
		return committed;
	}

	private extendOverlay(entry: SessionEntry): void {
		const overlay = this.overlay;
		if (!overlay) return;
		if (
			entry.type === "custom" ||
			(entry.type === "message" && entry.message.role === "toolResult" && overlay.hasSyntheticToolMessages)
		) {
			this.overlay = undefined;
			return;
		}
		try {
			overlay.projection.append(entry);
		} catch (error) {
			if (!(error instanceof SessionProjectionError)) throw error;
			this.overlay = undefined;
		}
	}

	private entry(
		input: EntryInput,
		parentId = this.tree.leafId,
		id = this.tree.generateId(),
		timestamp = new Date().toISOString(),
	): SessionEntry {
		return { ...input, id, parentId, timestamp };
	}

	/** Steady-state appends resolve once the bytes have been handed to the operating system, without fsync. */
	private async append(input: EntryInput): Promise<string> {
		const captured = snapshot(input);
		return this.enqueueWrite(async () => (await this.commit(this.entry(captured))).id);
	}

	/** Steady-state appends resolve once their bytes have been handed to the operating system, without fsync. */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): Promise<string> {
		return this.append({ type: "message", message });
	}

	appendThinkingLevelChange(thinkingLevel: string): Promise<string> {
		return this.append({ type: "thinking_level_change", thinkingLevel });
	}

	appendModelChange(provider: string, modelId: string): Promise<string> {
		return this.append({ type: "model_change", provider, modelId });
	}

	async appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): Promise<UsageEntry> {
		const captured = snapshot({ type: "usage" as const, kind, provider, model, usage, note });
		return this.enqueueWrite(async () => {
			const entry = await this.commit(this.entry(captured));
			if (entry.type !== "usage") throw new Error("Committed entry is not usage");
			return entry;
		});
	}

	async appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
		systemMessage?: SystemMessage,
	): Promise<string> {
		const captured = snapshot({ details, usage, systemMessage });
		return this.enqueueWrite(async () => {
			const id = this.tree.generateId();
			const timestamp = new Date().toISOString();
			const system = captured.systemMessage ?? getCurrentSystemMessage(this.getProjectionView().messages);
			const entry = this.entry(
				{
					type: "compaction",
					summary,
					firstKeptEntryId: firstKeptEntryId ?? id,
					tokensBefore,
					...captured,
					fromHook,
					systemMessage: system ? { ...system, timestamp: Date.parse(timestamp) } : undefined,
				},
				this.tree.leafId,
				id,
				timestamp,
			);
			return (await this.commit(entry)).id;
		});
	}

	appendCustomEntry(customType: string, data?: unknown): Promise<string> {
		return this.append({ type: "custom", customType, data });
	}

	appendSessionInfo(name: string): Promise<string> {
		return this.append({ type: "session_info", name });
	}

	getSessionName(): string | undefined {
		return this.tree.name;
	}

	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): Promise<string> {
		return this.append({ type: "custom_message", customType, content, display, details });
	}

	async appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): Promise<string> {
		const captured = snapshot(replacement);
		return this.enqueueWrite(async () => {
			const target = this.getEntry(targetId);
			const role = target?.type === "message" ? target.message.role : undefined;
			const normalized =
				captured && typeof captured.content === "string" && (role === "assistant" || role === "toolResult")
					? { content: [{ type: "text" as const, text: captured.content }] }
					: captured;
			return (await this.commit(this.entry({ type: "context_edit", targetId, replacement: normalized }))).id;
		});
	}

	getLeafId(): string | null {
		return this.tree.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		const leaf = this.getLeafId();
		return leaf === null ? undefined : this.getEntry(leaf);
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.tree.getEntry(id);
	}

	getChildren(parentId: string): SessionEntry[] {
		return this.tree.getChildren(parentId);
	}

	getLabel(id: string): string | undefined {
		return this.tree.getLabel(id);
	}

	appendLabelChange(targetId: string, label: string | undefined): Promise<string> {
		return this.append({ type: "label", targetId, label: label || undefined });
	}

	getSystemState(): {
		readonly timestamp?: number;
		readonly sections: Readonly<Record<string, string>>;
		readonly tools: ReadonlyMap<string, Tool>;
		head: SystemState["head"];
	} {
		return this.activeCache().system;
	}

	getBranch(fromId?: string): SessionEntry[] {
		return this.tree.getBranch(fromId);
	}

	buildContextEntries(): SessionEntry[] {
		return this.activeCache().getContextEntries();
	}

	private projectionCache(replacements: readonly ProjectionReplacement[]): ProjectionCache {
		if (replacements.length === 0) return this.activeCache();
		const key = JSON.stringify(replacements);
		if (this.overlay?.key !== key) {
			this.overlay = {
				key,
				projection: new ProjectionCache(projectBranch(this.tree.getBranch(), structuredClone(replacements)), true),
				hasSyntheticToolMessages: replacements.some(
					({ message }) => message.role === "assistant" || message.role === "toolResult",
				),
			};
		}
		return this.overlay.projection;
	}

	/** Internal request view. Its arrays grow in place as the journal appends entries. */
	getProjectionView(replacements: readonly ProjectionReplacement[] = []): SessionProjectionView {
		return this.projectionCache(replacements).getView();
	}

	buildSessionProjection(replacements: readonly ProjectionReplacement[] = []): SessionProjection {
		return this.projectionCache(replacements).getProjection();
	}

	buildSessionContext(replacements?: readonly ProjectionReplacement[]): SessionContext {
		const { messages, thinkingLevel, model } = this.getProjectionView(replacements);
		return { messages: messages.slice(), thinkingLevel, model };
	}

	getHeader(): SessionHeader {
		return this.tree.header;
	}

	getEntryCount(): number {
		return this.tree.count;
	}

	getEntries(): SessionEntry[] {
		return this.tree.getEntries();
	}

	getTree(): ReturnType<SessionTree["getTree"]> {
		return this.tree.getTree();
	}

	branch(branchFromId: string, signal?: AbortSignal): void {
		this.requireIdle();
		signal?.throwIfAborted();
		if (branchFromId === this.getLeafId()) return;
		if (!this.getEntry(branchFromId)) throw new SessionProjectionError(branchFromId, "entry not found");
		const cache = new ProjectionCache(projectBranch(this.getBranch(branchFromId)));
		signal?.throwIfAborted();
		this.tree.moveLeaf(branchFromId);
		this.cache = cache;
		this.overlay = undefined;
	}

	resetLeaf(signal?: AbortSignal): void {
		this.requireIdle();
		signal?.throwIfAborted();
		this.tree.moveLeaf(null);
		this.cache = undefined;
		this.overlay = undefined;
	}

	async branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
		signal?: AbortSignal,
	): Promise<string> {
		const originalLeaf = this.tree.leafId;
		const captured = snapshot({ details, usage });
		return this.enqueueWrite(async () => {
			signal?.throwIfAborted();
			if (originalLeaf !== this.tree.leafId) throw new Error("Active branch changed before writing its summary");
			const entry = this.entry(
				{
					type: "branch_summary",
					fromId: originalLeaf ?? "root",
					summary,
					...captured,
					fromHook,
				},
				branchFromId,
			);
			return (await this.commit(entry, signal)).id;
		});
	}

	createBranchedSession(leafId: string): Promise<string | undefined> {
		return this.enqueue(async () => {
			const next = await this.stageBranch(leafId);
			try {
				await this.journal.close();
			} catch (error) {
				await next.close();
				throw error;
			}
			this.replace(next.journal, next.cache);
			return this.getSessionFile();
		});
	}
}
