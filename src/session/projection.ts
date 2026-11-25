import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import type { CompactionEntry, ContextEditEntry, SessionContext, SessionEntry, SessionProjection } from "./types.ts";

export interface ProjectionReplacement {
	firstEntryId: string;
	lastEntryId: string;
	message: AgentMessage;
}

export class SessionProjectionError extends Error {
	readonly entryId: string;

	constructor(entryId: string, reason: string) {
		super(`Session entry ${entryId}: ${reason}`);
		this.name = "SessionProjectionError";
		this.entryId = entryId;
	}
}

export class ProjectionReplacementError extends SessionProjectionError {
	constructor(entryId: string, reason: string) {
		super(entryId, reason);
		this.name = "ProjectionReplacementError";
	}
}

function buildPath(entries: SessionEntry[], leafId?: string | null, byId?: Map<string, SessionEntry>): SessionEntry[] {
	const leaf = leafId === null ? undefined : (leafId ?? entries.at(-1)?.id);
	if (leaf === undefined) return [];
	// Managed sessions supply an indexed branch. The flat-array API also accepts a caller's index.
	const index = byId ?? new Map(entries.map((entry) => [entry.id, entry]));
	const path: SessionEntry[] = [];
	const visited = new Set<string>();
	let id: string | null = leaf;
	while (id !== null) {
		if (visited.has(id)) throw new SessionProjectionError(id, "cyclic parent link");
		visited.add(id);
		const entry = index.get(id);
		if (!entry) throw new SessionProjectionError(id, "unknown entry");
		path.push(entry);
		id = entry.parentId;
	}
	return path.reverse();
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	return entries.findLast((entry) => entry.type === "compaction") ?? null;
}

export function applySessionSettings(
	settings: Pick<SessionContext, "thinkingLevel" | "model">,
	entry: SessionEntry,
): void {
	if (entry.type === "thinking_level_change") settings.thinkingLevel = entry.thinkingLevel;
	if (entry.type === "model_change") settings.model = { provider: entry.provider, modelId: entry.modelId };
	if (entry.type === "message" && entry.message.role === "assistant") {
		settings.model = { provider: entry.message.provider, modelId: entry.message.model };
	}
}

function normalizeSystem(message: SystemMessage): SystemMessage {
	return message.content == null ? { ...message, content: "" } : message;
}

export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (message.role === "system") return [normalizeSystem(message)];
			if (
				(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
				message.content == null
			) {
				return [{ ...message, content: [] }];
			}
			return [message];
		}
		case "custom_message":
			return [
				{
					role: "custom",
					customType: entry.customType,
					content: entry.content ?? [],
					display: entry.display,
					details: entry.details,
					timestamp: Date.parse(entry.timestamp),
				},
			];
		case "branch_summary":
			return entry.summary
				? [
						{
							role: "branchSummary",
							summary: entry.summary,
							fromId: entry.fromId,
							timestamp: Date.parse(entry.timestamp),
						},
					]
				: [];
		case "compaction": {
			const summary: AgentMessage = {
				role: "compactionSummary",
				summary: entry.summary,
				tokensBefore: entry.tokensBefore,
				timestamp: Date.parse(entry.timestamp),
			};
			return entry.systemMessage ? [normalizeSystem(entry.systemMessage), summary] : [summary];
		}
		default:
			return [];
	}
}

export function isEditableEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "custom_message" ||
		(entry.type === "message" &&
			(entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult"))
	);
}

export function projectContextEntry(entry: SessionEntry, edit?: ContextEditEntry): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit || !isEditableEntry(entry)) return messages;
	if (edit.replacement === null) return [];
	const replacement = edit.replacement.content;
	return messages.map((message): AgentMessage => {
		if (message.role === "assistant") {
			if (typeof replacement === "string") return { ...message, content: [{ type: "text", text: replacement }] };
			if (replacement.some((block) => block.type === "image")) {
				throw new SessionProjectionError(edit.id, "assistant replacements cannot contain images");
			}
			const content = replacement.filter((block) => block.type !== "image");
			const toolIds = new Set(message.content.filter((block) => block.type === "toolCall").map((block) => block.id));
			for (const block of content) {
				if (block.type === "toolCall" && !toolIds.delete(block.id)) {
					throw new SessionProjectionError(edit.id, `context edit inserts tool call ${block.id}`);
				}
			}
			return { ...message, content };
		}
		if (message.role === "toolResult" && typeof replacement === "string") {
			return { ...message, content: [{ type: "text", text: replacement }] };
		}
		if (message.role === "user" || message.role === "custom" || message.role === "toolResult") {
			if (
				typeof replacement !== "string" &&
				replacement.some((block) => block.type !== "text" && block.type !== "image")
			) {
				throw new SessionProjectionError(edit.id, `invalid replacement blocks for ${message.role}`);
			}
			const content =
				typeof replacement === "string"
					? replacement
					: replacement.filter((block) => block.type === "text" || block.type === "image");
			if (message.role === "toolResult") {
				return { ...message, content: typeof content === "string" ? [{ type: "text", text: content }] : content };
			}
			return { ...message, content };
		}
		return message;
	});
}

/** Tool results belong to the current assistant turn. System deltas and non-message entries are transparent. */
export class ToolPairing {
	private calls = new Map<string, string>();

	get hasPendingCalls(): boolean {
		return this.calls.size > 0;
	}

	check(message: AgentMessage, entryId: string): void {
		if (message.role === "toolResult" && !this.calls.has(message.toolCallId)) {
			throw new SessionProjectionError(entryId, `tool result has no matching call ${message.toolCallId}`);
		}
	}

	accept(message: AgentMessage, entryId: string, strict = true): string | undefined {
		if (strict) this.check(message, entryId);
		if (message.role === "toolResult") {
			const call = this.calls.get(message.toolCallId);
			this.calls.delete(message.toolCallId);
			return call;
		}
		if (message.role === "system" || (message.role === "bashExecution" && message.excludeFromContext)) return;
		this.calls.clear();
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			for (const block of message.content) {
				if (block.type === "toolCall") this.calls.set(block.id, entryId);
			}
		}
	}
}

function walkPairs(
	path: SessionEntry[],
	check: (call: string, result: string, toolCallId: string) => void,
	checkpoint?: CompactionEntry,
): void {
	const pairing = new ToolPairing();
	for (const entry of path) {
		// Historical compaction and branch boundaries do not issue calls/results themselves.
		if (entry.type === "compaction") {
			if (entry === checkpoint && pairing.hasPendingCalls) {
				throw new SessionProjectionError(entry.id, "compaction interrupts a pending tool exchange");
			}
			continue;
		}
		for (const message of sessionEntryToContextMessages(entry)) {
			const call = pairing.accept(message, entry.id, false);
			if (call !== undefined && message.role === "toolResult") check(call, entry.id, message.toolCallId);
		}
	}
}

function locateCheckpoint(path: SessionEntry[], positions: Map<string, number>): number {
	let latest = -1;
	for (const [index, entry] of path.entries()) {
		if (entry.type !== "compaction") continue;
		const kept = positions.get(entry.firstKeptEntryId);
		if (kept === undefined || kept > index) {
			throw new SessionProjectionError(entry.id, `invalid firstKeptEntryId ${entry.firstKeptEntryId}`);
		}
		latest = index;
	}
	return latest;
}

function selectContext(path: SessionEntry[], positions: Map<string, number>, checkpointIndex: number): SessionEntry[] {
	const checkpoint = path[checkpointIndex];
	if (checkpoint?.type !== "compaction") return path;
	const kept = positions.get(checkpoint.firstKeptEntryId);
	if (kept === undefined) {
		throw new SessionProjectionError(checkpoint.id, `invalid firstKeptEntryId ${checkpoint.firstKeptEntryId}`);
	}
	walkPairs(
		path,
		(call, result, toolCallId) => {
			const callIndex = positions.get(call);
			const resultIndex = positions.get(result);
			if (callIndex === undefined || resultIndex === undefined) return;
			const keepsCall = callIndex >= kept;
			const keepsResult = resultIndex >= kept;
			if (keepsCall !== keepsResult) {
				throw new SessionProjectionError(checkpoint.id, `compaction cuts tool exchange ${toolCallId}`);
			}
		},
		checkpoint,
	);
	return [
		checkpoint,
		...path.slice(kept, checkpointIndex).filter((entry) => entry.type !== "message" || entry.message.role !== "system"),
		...path.slice(checkpointIndex + 1),
	];
}

export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const path = buildPath(entries, leafId, byId);
	const positions = new Map(path.map((entry, index) => [entry.id, index]));
	return selectContext(path, positions, locateCheckpoint(path, positions));
}

/** Reconstruct a complete checkpoint for legacy compactions without a saved system snapshot. */
function legacyCheckpoint(path: SessionEntry[], end: number): AgentMessage | undefined {
	const system: AgentMessage[] = [];
	for (let index = end - 1; index >= 0; index--) {
		const entry = path[index];
		if (entry?.type === "compaction" && entry.systemMessage) {
			system.push(normalizeSystem(entry.systemMessage));
			break;
		}
		if (entry?.type === "message" && entry.message.role === "system") {
			system.push(...sessionEntryToContextMessages(entry));
		}
	}
	return getCurrentSystemMessage(system.reverse());
}

function replacementRanges(
	replacements: readonly ProjectionReplacement[],
	positions: Map<string, number>,
	checkpoint: number,
): Map<number, { end: number; replacement: ProjectionReplacement }> {
	const ranges = replacements
		.map((replacement) => {
			const { firstEntryId, lastEntryId } = replacement;
			const start = positions.get(firstEntryId);
			const end = positions.get(lastEntryId);
			if (start === undefined || end === undefined) {
				throw new ProjectionReplacementError(firstEntryId, "replacement endpoints must be on the active branch");
			}
			if (end < start) throw new ProjectionReplacementError(firstEntryId, "replacement endpoints are reversed");
			if (start <= checkpoint)
				throw new ProjectionReplacementError(firstEntryId, "replacement must follow the latest compaction");
			return { start, end, replacement };
		})
		.sort((a, b) => a.start - b.start);

	let previousEnd = checkpoint;
	const byStart = new Map<number, { end: number; replacement: ProjectionReplacement }>();
	for (const range of ranges) {
		if (range.start <= previousEnd)
			throw new ProjectionReplacementError(range.replacement.firstEntryId, "overlapping replacements");
		previousEnd = range.end;
		byStart.set(range.start, range);
	}
	return byStart;
}

export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	replacements: readonly ProjectionReplacement[] = [],
): SessionProjection {
	return projectBranch(buildPath(entries, leafId, byId), replacements);
}

export function projectBranch(
	path: SessionEntry[],
	replacements: readonly ProjectionReplacement[] = [],
): SessionProjection {
	const positions = new Map(path.map((entry, index) => [entry.id, index]));
	const checkpoint = locateCheckpoint(path, positions);
	const selected = selectContext(path, positions, checkpoint);
	const ranges = replacementRanges(replacements, positions, checkpoint);
	const projection: SessionProjection = { entries: [], messages: [], thinkingLevel: "off", model: null };
	for (const entry of path) applySessionSettings(projection, entry);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of selected) {
		if (entry.type !== "context_edit") continue;
		const targetIndex = positions.get(entry.targetId);
		const editIndex = positions.get(entry.id);
		const target = targetIndex === undefined ? undefined : path[targetIndex];
		if (
			targetIndex === undefined ||
			editIndex === undefined ||
			targetIndex >= editIndex ||
			!target ||
			!isEditableEntry(target)
		) {
			throw new SessionProjectionError(entry.id, `invalid context edit target ${entry.targetId}`);
		}
		edits.set(entry.targetId, entry);
	}

	const editedCalls = new Map<string, Set<string>>();
	const replaced = new Map<string, ProjectionReplacement>();
	let active: { end: number; replacement: ProjectionReplacement } | undefined;
	for (const sourceEntry of selected) {
		const position = positions.get(sourceEntry.id);
		if (position === undefined) throw new SessionProjectionError(sourceEntry.id, "entry is outside the branch");
		active = ranges.get(position) ?? active;
		const edit = edits.get(sourceEntry.id);
		let messages =
			sourceEntry.type === "compaction" && position !== checkpoint ? [] : projectContextEntry(sourceEntry, edit);
		if (sourceEntry.type === "compaction" && position === checkpoint && !sourceEntry.systemMessage) {
			const system = legacyCheckpoint(path, checkpoint);
			if (system) messages.unshift(system);
		}
		if (edit) {
			editedCalls.set(
				sourceEntry.id,
				new Set(
					messages.flatMap((message) =>
						message.role === "assistant"
							? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
							: [],
					),
				),
			);
		}
		if (active) {
			replaced.set(sourceEntry.id, active.replacement);
			messages = messages.filter(
				(message) => sourceEntry.type === "message" && sourceEntry.message.role === "user" && message.role === "user",
			);
		}
		if (active?.end === position) {
			messages.push(active.replacement.message);
			active = undefined;
		}
		projection.entries.push({ sourceEntry, messages });
		projection.messages.push(...messages);
	}

	if (edits.size > 0 || replaced.size > 0) {
		walkPairs(selected, (call, result, toolCallId) => {
			const edit = edits.get(call);
			const resultEdit = edits.get(result);
			if ((edit && !editedCalls.get(call)?.has(toolCallId)) || resultEdit?.replacement === null) {
				throw new SessionProjectionError(
					edit?.id ?? resultEdit?.id ?? result,
					`context edit cuts tool exchange ${toolCallId}`,
				);
			}
			const replacement = replaced.get(call);
			const resultReplacement = replaced.get(result);
			if (replacement !== resultReplacement) {
				throw new ProjectionReplacementError(
					(replacement ?? resultReplacement)?.firstEntryId ?? result,
					`replacement cuts tool exchange ${toolCallId}`,
				);
			}
		});
	}
	const pairing = new ToolPairing();
	for (const { sourceEntry, messages } of projection.entries) {
		for (const message of messages) {
			try {
				pairing.accept(message, sourceEntry.id);
			} catch (error) {
				if (replacements.length === 0 || !(error instanceof SessionProjectionError)) throw error;
				throw new ProjectionReplacementError(sourceEntry.id, error.message);
			}
		}
	}
	return projection;
}

export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	replacements?: readonly ProjectionReplacement[],
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId, replacements);
	return { messages, thinkingLevel, model };
}
