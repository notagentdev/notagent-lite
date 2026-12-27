import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import { SessionProjectionError } from "./errors.ts";
import { ToolPairing } from "./pairing.ts";
import { isEditableEntry, validateBranch } from "./structure.ts";
import type { CompactionEntry, ContextEditEntry, SessionContext, SessionEntry, SessionProjection } from "./types.ts";

/** Replaces a range while keeping its user messages and system/tool state updates in place and in order. */
export interface ProjectionReplacement {
	firstEntryId: string;
	lastEntryId: string;
	message: AgentMessage;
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

export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	switch (entry.type) {
		case "message":
			return [entry.message];
		case "custom_message":
			return [
				{
					role: "custom",
					customType: entry.customType,
					content: entry.content,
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
			return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
		}
		default:
			return [];
	}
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

function selectContext(path: SessionEntry[], checkpointIndex: number, kept: number): SessionEntry[] {
	const checkpoint = path[checkpointIndex];
	if (checkpoint?.type !== "compaction") return path;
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
	const { checkpointIndex, retainedStart } = validateBranch(path).floor;
	return selectContext(path, checkpointIndex, retainedStart);
}

/** Reconstruct a complete checkpoint for legacy compactions without a saved system snapshot. */
export function legacyCheckpoint(path: readonly SessionEntry[], end: number): SystemMessage | undefined {
	const system: AgentMessage[] = [];
	for (let index = end - 1; index >= 0; index--) {
		const entry = path[index];
		if (entry?.type === "compaction" && entry.systemMessage) {
			system.push(entry.systemMessage);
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
	const branch = validateBranch(path);
	const { checkpointIndex: checkpoint, retainedStart } = branch.floor;
	const selected = selectContext(path, checkpoint, retainedStart);
	const ranges = replacementRanges(replacements, positions, checkpoint);
	const projection: SessionProjection = { entries: [], messages: [], thinkingLevel: "off", model: null };
	for (const entry of path) applySessionSettings(projection, entry);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of selected) {
		if (entry.type !== "context_edit") continue;
		edits.set(entry.targetId, entry);
	}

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
		if (active) {
			replaced.set(sourceEntry.id, active.replacement);
			messages = messages.filter((message) => message.role === "user" || message.role === "system");
		}
		if (active?.end === position) {
			messages.push(active.replacement.message);
			active = undefined;
		}
		projection.entries.push({ sourceEntry, messages });
		projection.messages.push(...messages);
	}

	if (replaced.size > 0) {
		const raw = new ToolPairing();
		for (const entry of selected) {
			if (entry.type !== "message") continue;
			const pair = raw.accept(entry.message, entry.id);
			if (!pair?.call || !pair.exchange) continue;
			const first = replaced.get(pair.exchange.assistantEntryId);
			const last = replaced.get(entry.id);
			if (first !== last) {
				throw new ProjectionReplacementError(
					(first ?? last)?.firstEntryId ?? entry.id,
					`replacement cuts tool exchange ${pair.call.id}`,
				);
			}
		}
		for (const { assistantEntryId } of raw.pending()) {
			const replacement = replaced.get(assistantEntryId);
			if (replacement) {
				throw new ProjectionReplacementError(replacement.firstEntryId, "replacement cuts a pending tool exchange");
			}
		}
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
