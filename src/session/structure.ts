import { PendingToolCallsError, SessionProjectionError } from "./errors.ts";
import { type BranchChange, type PairingChange, ToolExchange, ToolPairing } from "./pairing.ts";
import type { ContextEditEntry, PendingToolCall, SessionEntry, SessionTreeNode } from "./types.ts";

export function isEditableEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "custom_message" ||
		(entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role))
	);
}

function validateEdit(target: SessionEntry, edit: ContextEditEntry, exchange?: ToolExchange): void {
	const role = target.type === "message" ? target.message.role : "custom";
	const replacement = edit.replacement?.content;
	if (role === "toolResult" && edit.replacement === null) {
		throw new SessionProjectionError(edit.id, "context edit cuts tool exchange by removing its result");
	}
	const calls = Array.isArray(replacement) ? replacement.filter((block) => block.type === "toolCall") : [];
	if (Array.isArray(replacement)) {
		const invalid =
			role === "assistant"
				? replacement.some((block) => block.type === "image")
				: replacement.some((block) => block.type !== "text" && block.type !== "image");
		if (invalid) throw new SessionProjectionError(edit.id, `invalid replacement blocks for ${role}`);
	}
	if (role !== "assistant") return;
	const issued =
		target.type === "message" &&
		target.message.role === "assistant" &&
		target.message.stopReason !== "error" &&
		target.message.stopReason !== "aborted";
	const matched = new Map<string, number>();
	for (const call of calls) {
		const index = matched.get(call.id) ?? 0;
		const original = exchange?.byId.get(call.id)?.slots[index]?.toolCall;
		if (!original) throw new SessionProjectionError(edit.id, `context edit inserts tool call ${call.id}`);
		if (issued && original.name !== call.name) {
			throw new SessionProjectionError(edit.id, `context edit changes tool call identity ${call.id}`);
		}
		matched.set(call.id, index + 1);
	}
	// Every issued slot must remain available, including slots awaiting interruption results.
	if (issued && exchange && calls.length !== exchange.slots.length) {
		throw new SessionProjectionError(edit.id, "context edit cuts tool exchange by removing a call");
	}
}

interface BranchPosition {
	entry: SessionEntry;
	depth: number;
}

export interface CompactionFloor {
	checkpointIndex: number;
	retainedStart: number;
}

/** A self-anchor is the explicit retain-none marker. */
function checkpointFloor(
	entryId: string,
	anchorId: string | null,
	depth: number,
	anchor: BranchPosition | undefined,
	floor: number,
): number {
	if (anchorId === null) return depth + 1;
	if (!anchor || anchor.depth < floor) {
		throw new SessionProjectionError(
			entryId,
			`invalid firstKeptEntryId ${anchorId}: anchor must be an ancestor at or after the retained floor`,
		);
	}
	return anchor.depth;
}

/** Mutable state along one path. Undo lets sibling branches share the prefix without copying it. */
export class BranchValidation {
	private readonly positions = new Map<string, BranchPosition>();
	private readonly assistants = new Map<string, ToolExchange>();
	private readonly pairing = new ToolPairing();
	private readonly results: { depth: number; callDepth: number }[] = [];
	private checkpoint: CompactionFloor = { checkpointIndex: -1, retainedStart: 0 };

	get floor(): CompactionFloor {
		return this.checkpoint;
	}

	get hasPending(): boolean {
		return this.pairing.openExchange !== undefined;
	}

	pending(activeOnly = false): readonly PendingToolCall[] {
		return this.pairing.pending(activeOnly);
	}

	enter(entry: SessionEntry, appending = false): BranchChange {
		const depth = this.positions.size;
		const position = { entry, depth };
		const previous = this.checkpoint;
		const assistant =
			entry.type === "message" && entry.message.role === "assistant"
				? new ToolExchange(entry.id, entry.message, depth)
				: undefined;
		const change = this.validateEntry(entry, depth, appending, assistant);
		const next = this.checkpoint;
		const result = change?.call && change.exchange ? { depth, callDepth: change.exchange.position } : undefined;
		const indexEntry = () => {
			this.positions.set(entry.id, position);
			if (assistant) this.assistants.set(entry.id, assistant);
			if (result) this.results.push(result);
		};
		indexEntry();
		return {
			undo: () => {
				this.checkpoint = previous;
				this.positions.delete(entry.id);
				this.assistants.delete(entry.id);
				if (result) this.results.pop();
				change?.undo();
			},
			redo: () => {
				this.checkpoint = next;
				indexEntry();
				change?.redo();
			},
		};
	}

	validateCompaction(entryId: string, anchorId: string | null, appending = true): number {
		if (appending) this.pairing.requireComplete(entryId);
		const anchor = anchorId === null ? undefined : this.positions.get(anchorId);
		const floor = this.checkpoint.retainedStart;
		const retainedStart = checkpointFloor(entryId, anchorId, this.positions.size, anchor, floor);
		if (appending && retainedStart > floor) {
			for (let index = this.results.length - 1; index >= 0; index--) {
				const result = this.results[index];
				if (!result || result.depth < retainedStart) break;
				if (result.callDepth >= floor && result.callDepth < retainedStart) {
					throw new SessionProjectionError(entryId, "compaction cuts tool exchange");
				}
			}
		}
		return retainedStart;
	}

	private validateEntry(
		entry: SessionEntry,
		depth: number,
		appending: boolean,
		assistant?: ToolExchange,
	): PairingChange | undefined {
		switch (entry.type) {
			case "compaction": {
				const retainedStart = this.validateCompaction(
					entry.id,
					entry.firstKeptEntryId === entry.id ? null : entry.firstKeptEntryId,
					appending,
				);
				this.checkpoint = { checkpointIndex: depth, retainedStart };
				return this.pairing.retainFrom(retainedStart);
			}
			case "context_edit": {
				const target = this.positions.get(entry.targetId)?.entry;
				if (!target || !isEditableEntry(target)) {
					throw new SessionProjectionError(entry.id, `invalid context edit target ${entry.targetId}`);
				}
				validateEdit(target, entry, this.assistants.get(target.id));
				break;
			}
			case "message":
				return this.pairing.accept(entry.message, entry.id, appending, assistant, !appending);
			case "branch_summary":
			case "custom_message":
				if (appending) this.pairing.requireComplete(entry.id);
				break;
		}
	}
}

export function validateBranch(path: readonly SessionEntry[]): BranchValidation {
	const branch = new BranchValidation();
	for (const entry of path) branch.enter(entry);
	return branch;
}

/** Validate all paths in linear time, including references to entries outside the current ancestry. */
export function validateSessionStructure(roots: readonly SessionTreeNode[], entries: readonly SessionEntry[]): void {
	const lines = new Map(entries.map((entry, index) => [entry.id, index]));
	const branch = new BranchValidation();
	const stack: (SessionTreeNode | (() => void))[] = roots.slice().reverse();
	while (stack.length) {
		const next = stack.pop();
		if (!next) break;
		if (typeof next === "function") {
			next();
			continue;
		}
		const { undo } = branch.enter(next.entry);
		stack.push(undo);
		for (let index = next.children.length - 1; index >= 0; index--) {
			const child = next.children[index];
			if (child) stack.push(child);
		}
	}
	for (const [index, entry] of entries.entries()) {
		if (entry.type === "label") {
			const target = lines.get(entry.targetId);
			if (target === undefined || target >= index) {
				throw new SessionProjectionError(entry.id, `invalid label target ${entry.targetId}`);
			}
		}
		if (entry.type === "branch_summary") {
			const source = lines.get(entry.fromId);
			// Pi uses "root" when the source branch has no leaf.
			if (entry.fromId !== "root" || source !== undefined) {
				if (source === undefined || source >= index) {
					throw new SessionProjectionError(entry.id, `invalid branch summary source ${entry.fromId}`);
				}
			}
		}
	}
}

export function checkBranchSummarySource(entry: SessionEntry, source: BranchValidation): void {
	if (source.hasPending) throw new PendingToolCallsError(entry.id, source.pending());
}

/** A suffix can start with results for calls issued on the shared part of a branch. */
export function validateSummarySuffix(entries: readonly SessionEntry[]): void {
	const pairing = new ToolPairing();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role === "toolResult" && !pairing.openExchange) continue;
		pairing.accept(entry.message, entry.id);
	}
	pairing.requireComplete(entries.at(-1)?.id ?? "branch summary");
}

/** Inspect the existing retention floor and optionally validate a prospective checkpoint. */
export function inspectCompactionRetention(
	path: readonly SessionEntry[],
	prospectiveAnchor?: string | null,
): CompactionFloor {
	const branch = validateBranch(path);
	if (prospectiveAnchor !== undefined) branch.validateCompaction("compaction", prospectiveAnchor);
	return branch.floor;
}
