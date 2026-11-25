import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage, type Tool, type UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionProjection } from "../session/index.ts";
import {
	buildSessionProjection,
	estimateContextTokens,
	estimateTokens,
	inspectCompactionRetention,
	PendingToolCallsError,
	type ProjectionReplacement,
	SessionProjectionError,
} from "../session/index.ts";
import { carryFileOps, createFileOps, crossedToolBoundaries, recordFileOps } from "./evidence.ts";
import type { CompactionPreparation, CompactionSettings, CutPointResult } from "./types.ts";

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	return settings.enabled && contextTokens > Math.max(0, contextWindow - settings.reserveTokens);
}

export interface CompactionRequest {
	systemPrompt?: SystemMessage["content"];
	tools?: Tool[];
	messages: readonly AgentMessage[];
}

/** Count the final request, including its request-local prompt, tools and admitted input. */
export function estimateRequestTokens({ systemPrompt, tools, messages }: CompactionRequest, inPlace = false): number {
	const leading: SystemMessage | undefined =
		systemPrompt?.length || tools?.length
			? { role: "system", content: systemPrompt ?? "", toolsAdded: tools?.length ? tools : undefined, timestamp: 0 }
			: undefined;
	if (inPlace)
		return messages.reduce(
			(tokens, message) => tokens + estimateTokens(message),
			leading ? estimateTokens(leading) : 0,
		);
	const head = getCurrentSystemMessage(leading ? [leading, ...messages] : messages);
	return messages.reduce(
		(tokens, message) => tokens + (message.role === "system" ? 0 : estimateTokens(message)),
		head ? estimateTokens(head) : 0,
	);
}

export function shouldCompactRequest(
	request: CompactionRequest,
	contextWindow: number,
	settings: CompactionSettings,
): boolean {
	return settings.enabled && shouldCompact(estimateRequestTokens(request), contextWindow, settings);
}

interface CutEntry {
	entry: SessionEntry;
	messages: readonly AgentMessage[];
}

function visibleConversation(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter(
		(message) =>
			message.role !== "system" &&
			message.role !== "compactionSummary" &&
			!(message.role === "bashExecution" && message.excludeFromContext),
	);
}

function startsTurn(message: AgentMessage): boolean {
	return (
		message.role === "user" ||
		message.role === "custom" ||
		message.role === "branchSummary" ||
		message.role === "bashExecution"
	);
}

function isTurnStart(entry: CutEntry | undefined): boolean {
	return entry?.messages.some(startsTurn) ?? false;
}

function cutEntries(entries: SessionEntry[], projection: SessionProjection): CutEntry[] {
	const byId = new Map(projection.entries.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]));
	return entries.map((entry) => ({
		entry,
		messages: entry.type === "compaction" ? [] : visibleConversation(byId.get(entry.id) ?? []),
	}));
}

function turnStart(entries: readonly CutEntry[], entryIndex: number, startIndex: number): number {
	for (let index = entryIndex; index >= startIndex; index--) {
		if (isTurnStart(entries[index])) return index;
	}
	return -1;
}

export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	return turnStart(cutEntries(entries, buildSessionProjection(entries)), entryIndex, startIndex);
}

function intrinsicConversation({ entry }: CutEntry): boolean {
	if (entry.type === "message") {
		return (
			entry.message.role !== "system" && !(entry.message.role === "bashExecution" && entry.message.excludeFromContext)
		);
	}
	return entry.type === "custom_message" || entry.type === "branch_summary";
}

function recoverySuffix(entries: readonly CutEntry[]): boolean {
	const omitted = new Set<string>();
	let omittedAssistant = false;
	for (const item of entries) {
		if (item.entry.type === "compaction" || item.messages.length) return false;
		if (intrinsicConversation(item)) {
			omitted.add(item.entry.id);
			omittedAssistant ||= item.entry.type === "message" && item.entry.message.role === "assistant";
		}
	}
	return (
		omittedAssistant &&
		!entries.some(
			({ entry }) => entry.type === "context_edit" && entry.replacement !== null && !omitted.has(entry.targetId),
		)
	);
}

function toolBoundaries(entries: readonly CutEntry[]): boolean[] {
	return crossedToolBoundaries(
		entries.map(({ entry, messages }) => {
			// An omitted exchange still occupies a raw range; a checkpoint must never bisect it.
			if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
				return [entry.message];
			}
			return messages;
		}),
	);
}

function isCutCandidate(item: CutEntry | undefined): boolean {
	return item?.messages.some((message) => message.role === "assistant" || startsTurn(message)) ?? false;
}

function findCut(entries: readonly CutEntry[], start: number, end: number, keepRecentTokens: number): CutPointResult {
	const crossed = toolBoundaries(entries);
	let oldestCandidate: number | undefined;
	let tokens = 0;
	let reachedBudget = false;
	for (let index = end - 1; index >= start; index--) {
		const item = entries[index];
		if (!item) continue;
		if (!crossed[index] && isCutCandidate(item)) oldestCandidate = index;
		for (const message of item.messages) tokens += estimateTokens(message);
		if (tokens > 0 && tokens >= keepRecentTokens) {
			reachedBudget = true;
			if (oldestCandidate !== undefined) break;
		}
	}
	let cut = oldestCandidate;
	if (cut === undefined) return { firstKeptEntryIndex: start, turnStartIndex: -1, isSplitTurn: false };

	if (reachedBudget && !crossed[cut + 1] && recoverySuffix(entries.slice(cut + 1, end))) {
		return { firstKeptEntryIndex: cut + 1, turnStartIndex: -1, isSplitTurn: false };
	}

	const turn = isTurnStart(entries[cut]) ? -1 : turnStart(entries, cut, start);
	// A split-turn prompt has its own boundary. Keep exchanges intact on that boundary too.
	const split = turn >= start && !crossed[turn];
	while (cut > start) {
		const previous = entries[cut - 1];
		if (!previous || previous.entry.type === "compaction" || intrinsicConversation(previous) || crossed[cut - 1]) break;
		cut--;
	}
	return { firstKeptEntryIndex: cut, turnStartIndex: split ? turn : -1, isSplitTurn: split };
}

export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	return findCut(cutEntries(entries, buildSessionProjection(entries)), startIndex, endIndex, keepRecentTokens);
}

function validateTurnAnchor(entries: readonly CutEntry[], firstKeptEntryId: string, start: number): void {
	const index = entries.findIndex(({ entry }) => entry.id === firstKeptEntryId);
	if (index < 0 || entries[index]?.entry.type === "compaction") {
		throw new Error(`Invalid compaction anchor: ${firstKeptEntryId}`);
	}
	for (let cursor = index; cursor < entries.length; cursor++) {
		const item = entries[cursor];
		if (!item || item.entry.type === "compaction" || !item.messages.length) continue;
		if (isCutCandidate(item)) return;
		break;
	}
	if (index > start && recoverySuffix(entries.slice(index))) return;
	throw new Error(`Invalid compaction anchor: ${firstKeptEntryId}`);
}

export interface CompactionCheckpoint {
	previousCompactionId?: string;
	systemMessage?: SystemMessage;
}

function checkpointState(previous: SessionEntry | undefined, projection: SessionProjection): CompactionCheckpoint {
	return {
		previousCompactionId: previous?.id,
		systemMessage: getCurrentSystemMessage(projection.messages),
	};
}

/** Validate a built-in or extension-supplied anchor before append. Null explicitly retains no entries. */
export function validateCompactionAnchor(
	branchEntries: SessionEntry[],
	firstKeptEntryId: string | null,
): CompactionCheckpoint {
	let retention: ReturnType<typeof inspectCompactionRetention>;
	try {
		retention = inspectCompactionRetention(branchEntries, firstKeptEntryId);
	} catch (error) {
		if (error instanceof SessionProjectionError && !(error instanceof PendingToolCallsError)) {
			throw new Error(`Invalid compaction anchor: ${firstKeptEntryId}`, { cause: error });
		}
		throw error;
	}
	const { checkpointIndex, retainedStart } = retention;
	const projection = buildSessionProjection(branchEntries);
	if (firstKeptEntryId !== null) {
		validateTurnAnchor(cutEntries(branchEntries, projection), firstKeptEntryId, retainedStart);
	}
	return checkpointState(branchEntries[checkpointIndex], projection);
}

export interface CompactionProjection {
	projection: SessionProjection;
	/** Supply the active ranges alongside the projection so neither summary cuts through a fold. */
	foldedRanges: readonly Pick<ProjectionReplacement, "firstEntryId" | "lastEntryId">[];
	/** The measured size of the context the compaction replaces, when the caller has a better measure than the messages alone. */
	tokensBefore?: number;
}

function planWithFolds(
	entries: readonly CutEntry[],
	start: number,
	keepRecentTokens: number,
	foldedRanges: CompactionProjection["foldedRanges"],
): CutPointResult {
	const cut = findCut(entries, start, entries.length, keepRecentTokens);
	if (!foldedRanges.length) return cut;
	const positions = new Map(entries.map(({ entry }, index) => [entry.id, index]));
	let retainedBoundary = cut.firstKeptEntryIndex;
	let splitBoundary = cut.turnStartIndex;
	for (const range of foldedRanges) {
		const from = positions.get(range.firstEntryId);
		const to = positions.get(range.lastEntryId);
		if (from === undefined || to === undefined || from < start || to < from) {
			throw new Error(`Invalid projected fold range: ${range.firstEntryId} to ${range.lastEntryId}`);
		}
		if (from < retainedBoundary && retainedBoundary <= to) retainedBoundary = from;
		if (from < splitBoundary && splitBoundary <= to) splitBoundary = -1;
	}
	if (retainedBoundary !== cut.firstKeptEntryIndex) {
		const earlier = findCut(entries, start, retainedBoundary + 1, 0);
		// Keep the entire fold when its raw boundary would otherwise be split.
		return { firstKeptEntryIndex: earlier.firstKeptEntryIndex, turnStartIndex: -1, isSplitTurn: false };
	}
	return { ...cut, turnStartIndex: splitBoundary, isSplitTurn: splitBoundary >= start };
}

/** Select the retained boundary from raw entries and summarize the caller's projected conversation. */
export function prepareCompaction(
	branchEntries: SessionEntry[],
	settings: CompactionSettings,
	projected?: CompactionProjection,
): (CompactionPreparation & CompactionCheckpoint) | undefined {
	if (!branchEntries.length) return undefined;
	const { checkpointIndex, retainedStart: start } = inspectCompactionRetention(branchEntries);

	const rawProjection = buildSessionProjection(branchEntries);
	if (checkpointIndex === branchEntries.length - 1) return undefined;
	const projection = projected?.projection ?? rawProjection;
	const entries = cutEntries(branchEntries, rawProjection);
	const cut = planWithFolds(entries, start, settings.keepRecentTokens, projected?.foldedRanges ?? []);
	const anchor = entries[cut.firstKeptEntryIndex]?.entry;
	if (!anchor || cut.firstKeptEntryIndex === start) return undefined;

	const historyEnd = cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex;
	const summaryEntries = cutEntries(branchEntries, projection);
	const messagesToSummarize = summaryEntries.slice(start, historyEnd).flatMap(({ messages }) => messages);
	const turnPrefixMessages = cut.isSplitTurn
		? summaryEntries.slice(historyEnd, cut.firstKeptEntryIndex).flatMap(({ messages }) => messages)
		: [];
	if (!messagesToSummarize.length && !turnPrefixMessages.length) return undefined;
	inspectCompactionRetention(branchEntries, anchor.id);
	validateTurnAnchor(entries, anchor.id, start);

	const previous = branchEntries[checkpointIndex];
	const fileOps = createFileOps();
	if (previous) carryFileOps(previous, fileOps);
	for (const { entry, messages } of entries.slice(start, cut.firstKeptEntryIndex)) {
		if (entry.type === "branch_summary") carryFileOps(entry, fileOps);
		for (const message of messages) recordFileOps(message, fileOps);
	}
	const checkpoint = checkpointState(previous, projection);
	const tokensBefore = projected?.tokensBefore ?? estimateContextTokens(projection.messages).tokens;

	return {
		firstKeptEntryId: anchor.id,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cut.isSplitTurn,
		tokensBefore,
		previousSummary: previous?.type === "compaction" ? previous.summary : undefined,
		fileOps,
		settings,
		...checkpoint,
	};
}

export function estimateSummaryText(text: string): number {
	const message: UserMessage = { role: "user", content: text, timestamp: 0 };
	return estimateTokens(message);
}
