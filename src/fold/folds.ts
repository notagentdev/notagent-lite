import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens, sessionEntryToContextMessages } from "../session/index.ts";
import type { SessionEntry } from "../session/types.ts";
import { foldMessage } from "./message.ts";
import { type FoldRecord, readFoldRecord, readUnfoldTarget } from "./records.ts";

/** A fold in force. `start` and `end` are inclusive indices into the branch it was resolved on. */
export interface ActiveFold {
	/** The id of the fold entry, which is how the model names the fold. */
	id: string;
	record: FoldRecord;
	start: number;
	end: number;
	/** Timestamp of the range's last entry, which the summary message carries. */
	endTimestamp: string;
}

/**
 * One unit the model can fold: an assistant message and the tool results it produced. Folding whole steps
 * keeps every tool call next to its result, which providers require. `start` and `end` are inclusive
 * branch indices; `id` is the assistant entry's id.
 */
export interface Step {
	id: string;
	/** The id of the step's last entry: its last tool result, or the assistant entry itself. */
	lastEntryId: string;
	start: number;
	end: number;
	tokens: number;
	preview: string;
}

/** What folding knows about one branch (root to leaf). */
export interface BranchFolds {
	branch: readonly SessionEntry[];
	/** Index of the first entry after the newest compaction; nothing before it can be folded. */
	first: number;
	/** Folds in force, sorted by start. */
	folds: ActiveFold[];
	/** Every step after the newest compaction, including folded ones and the newest. */
	steps: Step[];
	/** The steps the model may fold: not wholly inside a fold, and not the newest one. */
	foldable: Step[];
	/** Estimated tokens of each entry's model-visible messages; zero before `first`. */
	tokens: number[];
	/** The tool calls after the newest compaction that have a result, with the entry indices of both. */
	exchanges: ToolExchange[];
}

/** A tool call and its result, located by the branch indices of their entries. */
export interface ToolExchange {
	toolCallId: string;
	call: number;
	result: number;
}

const PREVIEW_TEXT_LENGTH = 70;

function messageRole(entry: SessionEntry): string | undefined {
	return entry.type === "message" && typeof entry.message.role === "string" ? entry.message.role : undefined;
}

export function isUserEntry(entry: SessionEntry): boolean {
	return messageRole(entry) === "user";
}

function sumTokens(messages: readonly AgentMessage[]): number {
	let total = 0;
	for (const message of messages) total += estimateTokens(message);
	return total;
}

function newestCompactionEnd(branch: readonly SessionEntry[]): number {
	return branch.findLastIndex((entry) => entry.type === "compaction") + 1;
}

/** An inclusive range of branch indices. */
export interface IndexRange {
	start: number;
	end: number;
}

export function contains(outer: IndexRange, inner: IndexRange): boolean {
	return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(a: IndexRange, b: IndexRange): boolean {
	return a.start <= b.end && b.start <= a.end;
}

/**
 * Replays the fold and unfold records after the newest compaction in order. `alsoUnfolded` names one more
 * fold to treat as taken back, which is how an unfold is previewed before it is recorded.
 */
function resolveFolds(
	branch: readonly SessionEntry[],
	first: number,
	exchanges: readonly ToolExchange[],
	alsoUnfolded?: string,
): ActiveFold[] {
	const suffix = Array.from(branch.entries()).slice(first);
	const positions = new Map<string, { index: number; timestamp: string }>();
	const unfolded = new Set<string>(alsoUnfolded === undefined ? [] : [alsoUnfolded]);
	for (const [index, entry] of suffix) {
		positions.set(entry.id, { index, timestamp: entry.timestamp });
		const target = readUnfoldTarget(entry);
		if (target !== undefined) unfolded.add(target);
	}

	let accepted: ActiveFold[] = [];
	for (const [index, entry] of suffix) {
		const record = unfolded.has(entry.id) ? undefined : readFoldRecord(entry);
		if (record === undefined) continue;
		const start = positions.get(record.firstEntryId);
		const end = positions.get(record.lastEntryId);
		// A fold covers what came before it, never itself or what follows.
		if (start === undefined || end === undefined || start.index > end.index || end.index >= index) continue;
		const candidate: ActiveFold = {
			id: entry.id,
			record,
			start: start.index,
			end: end.index,
			endTimestamp: end.timestamp,
		};
		// A range that only partly overlaps another fold, or that would orphan half of a tool exchange, cannot
		// be planned; a hand-edited file may still contain one, and the projection must not fail on it.
		if (accepted.some((fold) => overlaps(fold, candidate) && !contains(candidate, fold))) continue;
		if (separatedExchange(exchanges, candidate) !== undefined) continue;
		accepted = accepted.filter((fold) => !contains(candidate, fold));
		accepted.push(candidate);
	}
	return accepted.sort((a, b) => a.start - b.start);
}

function normalizeWhitespace(text: string): string {
	return text.split(/\s+/).filter(Boolean).join(" ");
}

function clip(text: string, length: number): string {
	return Array.from(text).slice(0, length).join("");
}

function stepPreview(messages: readonly AgentMessage[]): string {
	const tools: string[] = [];
	let text = "";
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") tools.push(block.name);
			if (block.type === "text" && text === "") text = normalizeWhitespace(block.text);
		}
	}
	return [tools.join(", "), clip(text, PREVIEW_TEXT_LENGTH)].filter(Boolean).join(" | ");
}

function collectSteps(
	branch: readonly SessionEntry[],
	first: number,
	messages: readonly (readonly AgentMessage[])[],
	tokens: readonly number[],
): Step[] {
	const steps: Step[] = [];
	let open: Step | undefined;
	for (const [index, entry] of Array.from(branch.entries()).slice(first)) {
		const role = messageRole(entry);
		const entryTokens = tokens[index] ?? 0;
		if (role === "assistant") {
			if (open) steps.push(open);
			const preview = stepPreview(messages[index] ?? []);
			open = { id: entry.id, lastEntryId: entry.id, start: index, end: index, tokens: entryTokens, preview };
		} else if (role === "toolResult") {
			if (open) {
				open.lastEntryId = entry.id;
				open.end = index;
				open.tokens += entryTokens;
			}
		} else if (role !== undefined) {
			// Anything else the model reads closes the step: a user message, a shell command the user ran.
			if (open) steps.push(open);
			open = undefined;
		}
	}
	if (open) steps.push(open);
	return steps;
}

function collectExchanges(messages: readonly (readonly AgentMessage[])[]): ToolExchange[] {
	const calls = new Map<string, number>();
	const exchanges: ToolExchange[] = [];
	for (const [index, entryMessages] of messages.entries()) {
		for (const message of entryMessages) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") calls.set(block.id, index);
				}
			}
			const call = message.role === "toolResult" ? calls.get(message.toolCallId) : undefined;
			if (message.role === "toolResult" && call !== undefined) {
				exchanges.push({ toolCallId: message.toolCallId, call, result: index });
			}
		}
	}
	return exchanges;
}

function inside(range: IndexRange, index: number): boolean {
	return range.start <= index && index <= range.end;
}

/** The first tool exchange that `range` would cut in two, if any. */
export function separatedExchange(exchanges: readonly ToolExchange[], range: IndexRange): ToolExchange | undefined {
	return exchanges.find((exchange) => inside(range, exchange.call) !== inside(range, exchange.result));
}

/** Analyses `branch` (root to leaf). With `alsoUnfolded`, the result is as if that fold had been taken back. */
export function analyzeBranch(branch: readonly SessionEntry[], alsoUnfolded?: string): BranchFolds {
	const first = newestCompactionEnd(branch);
	const messages = branch.map((entry, index) => (index < first ? [] : sessionEntryToContextMessages(entry)));
	const tokens = messages.map(sumTokens);
	const exchanges = collectExchanges(messages);
	const folds = resolveFolds(branch, first, exchanges, alsoUnfolded);
	const steps = collectSteps(branch, first, messages, tokens);
	const foldable = steps.slice(0, -1).filter((step) => !folds.some((fold) => contains(fold, step)));
	return { branch, first, folds, steps, foldable, tokens, exchanges };
}

/** The folds in force on `branch`, sorted by where they start. */
export function activeFolds(branch: readonly SessionEntry[]): ActiveFold[] {
	return analyzeBranch(branch).folds;
}

/** The steps the model may fold on `branch`, oldest first. */
export function foldableSteps(branch: readonly SessionEntry[]): Step[] {
	return analyzeBranch(branch).foldable;
}

/** Where the next fold has to begin: the oldest foldable step, or the fold right before it, which may be extended. */
export interface FoldStart {
	step: Step;
	precedingFold: ActiveFold | undefined;
}

export function nextFoldStart(view: BranchFolds): FoldStart | undefined {
	const step = view.foldable[0];
	if (step === undefined) return undefined;
	const preceding = view.folds.filter((fold) => fold.end < step.start).at(-1);
	return { step, precedingFold: preceding };
}

/** Prefix sums of token estimates over a branch, so that pricing any range costs constant time. */
export interface TokenLedger {
	/** `raw[i]`: estimated tokens of the entries before index `i`, as written. */
	raw: number[];
	/**
	 * `context[i]`: estimated tokens the entries before index `i` contribute to the model's context with the
	 * folds in force. Inside a fold only kept user messages count, and the fold's summary message is counted
	 * at the fold's last entry.
	 */
	context: number[];
}

function prefixSums(values: readonly number[]): number[] {
	const sums = [0];
	let total = 0;
	for (const value of values) {
		total += value;
		sums.push(total);
	}
	return sums;
}

export function tokenLedger(view: BranchFolds): TokenLedger {
	const contributions = view.tokens.slice();
	for (const fold of view.folds) {
		for (const [offset, entry] of view.branch.slice(fold.start, fold.end + 1).entries()) {
			if (!isUserEntry(entry)) contributions[fold.start + offset] = 0;
		}
		const summaryTokens = estimateTokens(foldMessage(fold.id, fold.record, fold.endTimestamp));
		contributions[fold.end] = (contributions[fold.end] ?? 0) + summaryTokens;
	}
	return { raw: prefixSums(view.tokens), context: prefixSums(contributions) };
}

/** Estimated tokens of the entries in the inclusive index range, as written. */
export function rawTokens(ledger: TokenLedger, start: number, end: number): number {
	return (ledger.raw[end + 1] ?? 0) - (ledger.raw[start] ?? 0);
}

/** Estimated tokens the context holds from index `start` to the end of the branch. */
export function contextTokensFrom(ledger: TokenLedger, start: number): number {
	return (ledger.context.at(-1) ?? 0) - (ledger.context[start] ?? 0);
}
