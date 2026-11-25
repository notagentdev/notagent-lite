import { randomUUID } from "node:crypto";
import { SessionProjectionError } from "./errors.ts";
import { validateSessionStructure } from "./structure.ts";
import type { SessionEntry, SessionHeader, SessionTreeNode } from "./types.ts";

export class SessionFormatError extends Error {
	readonly line: number;

	constructor(line: number, reason: string, cause?: unknown) {
		super(`Session line ${line}: ${reason}`, { cause });
		this.name = "SessionFormatError";
		this.line = line;
	}
}

export function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	const objects: object[] = [value];
	while (objects.length > 0) {
		const current = objects.pop();
		if (!current || Object.isFrozen(current)) continue;
		Object.freeze(current);
		for (const child of Object.values(current)) {
			if (typeof child === "object" && child !== null && !Object.isFrozen(child)) objects.push(child);
		}
	}
	return value;
}

export function isConversationEntry(entry: SessionEntry): boolean {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

export class SessionTree {
	private readonly byId = new Map<string, SessionEntry>();
	readonly header: SessionHeader;
	private readonly entries: SessionEntry[] = [];
	private readonly children = new Map<string | null, SessionEntry[]>();
	private readonly labels = new Map<string, { label: string; timestamp: string }>();
	private leaf: string | null = null;
	private sessionName: string | undefined;
	private conversation = false;

	constructor(header: SessionHeader, entries: SessionEntry[] = []) {
		this.header = deepFreeze(header);
		this.validate(entries);
		this.commit(entries);
		try {
			validateSessionStructure(this.getTree(), entries);
		} catch (error) {
			if (error instanceof SessionProjectionError) throw this.formatError(error.entryId, error.message, error);
			throw error;
		}
	}

	get leafId(): string | null {
		return this.leaf;
	}

	get count(): number {
		return this.entries.length;
	}

	get name(): string | undefined {
		return this.sessionName;
	}

	get hasConversation(): boolean {
		return this.conversation;
	}

	generateId(): string {
		const short = randomUUID().slice(0, 8);
		if (!this.byId.has(short)) return short;
		let id = randomUUID();
		while (this.byId.has(id)) id = randomUUID();
		return id;
	}

	validate(entries: SessionEntry[]): void {
		const staged = new Set<string>();
		for (const [index, entry] of entries.entries()) {
			const line = this.count + index + 2;
			if (this.byId.has(entry.id) || staged.has(entry.id)) {
				throw new SessionFormatError(line, `duplicate entry ID ${entry.id}`);
			}
			// A parent must precede its child in an append-only file. This also rules out cycles.
			if (entry.parentId !== null && !this.byId.has(entry.parentId) && !staged.has(entry.parentId)) {
				throw new SessionFormatError(line, `unknown or cyclic parent ${entry.parentId} for ${entry.id}`);
			}
			staged.add(entry.id);
		}
	}

	commit(entries: SessionEntry[]): void {
		for (const entry of entries) {
			deepFreeze(entry);
			this.byId.set(entry.id, entry);
			this.entries.push(entry);
			const siblings = this.children.get(entry.parentId);
			if (siblings) siblings.push(entry);
			else this.children.set(entry.parentId, [entry]);
			if (entry.type === "label") {
				if (entry.label) this.labels.set(entry.targetId, { label: entry.label, timestamp: entry.timestamp });
				else this.labels.delete(entry.targetId);
			}
			if (entry.type === "session_info") this.sessionName = entry.name?.trim() || undefined;
			this.conversation ||= isConversationEntry(entry);
			this.leaf = entry.id;
		}
	}

	moveLeaf(id: string | null): void {
		if (id !== null && !this.byId.has(id)) throw new Error(`Entry ${id} not found`);
		this.leaf = id;
	}

	formatError(id: string, reason: string, cause: unknown): SessionFormatError {
		return new SessionFormatError(this.entries.findIndex((entry) => entry.id === id) + 2, reason, cause);
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.byId.get(id);
	}

	getEntries(): SessionEntry[] {
		return this.entries.slice();
	}

	getChildren(id: string): SessionEntry[] {
		return this.children.get(id)?.slice() ?? [];
	}

	getLabel(id: string): string | undefined {
		return this.labels.get(id)?.label;
	}

	getBranch(id: string | null = this.leaf): SessionEntry[] {
		const branch: SessionEntry[] = [];
		while (id !== null) {
			const entry = this.byId.get(id);
			if (!entry) break;
			branch.push(entry);
			id = entry.parentId;
		}
		return branch.reverse();
	}

	getTree(): SessionTreeNode[] {
		const nodes = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];
		for (const entry of this.entries) {
			const label = this.labels.get(entry.id);
			const node: SessionTreeNode = { entry, children: [], label: label?.label, labelTimestamp: label?.timestamp };
			nodes.set(entry.id, node);
			if (entry.parentId === null) roots.push(node);
			else nodes.get(entry.parentId)?.children.push(node);
		}
		return roots;
	}

	/** Replay only resolved labels and reconnect successors of removed label records. */
	extractBranch(id: string): SessionEntry[] {
		const branch = this.getBranch(id);
		if (branch.length === 0) throw new Error(`Entry ${id} not found`);
		const entries: SessionEntry[] = [];
		const keptIds = new Set(branch.filter((entry) => entry.type !== "label").map((entry) => entry.id));
		const anchorRedirects = new Map<string, string>();
		let pendingLabels: string[] = [];
		let parentId: string | null = null;
		for (const entry of branch) {
			if (entry.type === "label") {
				pendingLabels.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabels) anchorRedirects.set(labelId, entry.id);
			pendingLabels = [];
			const copy =
				entry.type === "compaction"
					? {
							...entry,
							parentId,
							firstKeptEntryId: anchorRedirects.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId,
						}
					: entry.type === "branch_summary" && !keptIds.has(entry.fromId)
						? { ...entry, parentId, fromId: "root" }
						: { ...entry, parentId };
			entries.push(copy);
			parentId = entry.id;
		}

		const generated = new Set<string>();
		for (const entry of entries.slice()) {
			const label = this.labels.get(entry.id);
			if (!label) continue;
			let labelId = this.generateId();
			while (generated.has(labelId)) labelId = this.generateId();
			generated.add(labelId);
			entries.push({ type: "label", id: labelId, parentId, targetId: entry.id, ...label });
			parentId = labelId;
		}
		return entries;
	}
}
