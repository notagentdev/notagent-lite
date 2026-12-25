import {
	type ActiveFold,
	contains,
	type FoldAnalysis,
	type FoldInput,
	type IndexRange,
	type Step,
	toAnalysis,
} from "./folds.ts";
import { foldMessageTokenBound } from "./message.ts";
import { FOLD_ENTRY_TYPE, type FoldRecord, UNFOLD_ENTRY_TYPE, type UnfoldRecord } from "./records.ts";
import { resultIndex } from "./result-index.ts";

/** A fold that passed validation: the custom entry to append, and what it costs the prompt cache. */
export interface PlannedFold {
	customType: typeof FOLD_ENTRY_TYPE;
	data: FoldRecord;
	/** The fold this one extends (replaces by starting at its start), if any. */
	extendsFoldId: string | undefined;
	/**
	 * Estimated tokens after the fold's start that the next request re-sends without the prompt cache,
	 * not counting the new summary: the entries kept inside the range and everything after it.
	 */
	rewrittenTokens: number;
}

/** An unfold that passed validation: the custom entry to append, and what it costs the prompt cache. */
export interface PlannedUnfold {
	customType: typeof UNFOLD_ENTRY_TYPE;
	data: UnfoldRecord;
	/**
	 * Estimated tokens from the fold's start on that the next request re-sends without the prompt cache, at most:
	 * a provider that still holds the context from before the fold reads the restored part from its cache.
	 */
	rewrittenTokens: number;
}

export type PlanResult<T> = { ok: true; plan: T } | { ok: false; error: string };

export interface FoldRequest {
	from?: string;
	to?: string;
	summary: string;
	/** The runtime folds on its own; a reminder right after the last step leaves with it. */
	automatic?: true;
}

/** One end of a requested range: its branch index and the raw entry id the record names. */
interface Bound {
	index: number;
	entryId: string;
}

/**
 * What a fold over a range does to the next request. The fold pays off only when it removes more than its
 * summary adds, and the tail it leaves behind, which is re-sent without the prompt cache, is no larger than
 * that saving.
 */
export interface FoldBalance {
	/** Estimated tokens the range contributes to the context now, minus the entries the fold keeps in place. */
	removedTokens: number;
	/** Estimated tokens of the summary message the fold inserts (an upper bound). */
	summaryTokens: number;
	/** Estimated tokens the context holds after the range. */
	tailTokens: number;
}

function failure(error: string): { ok: false; error: string } {
	return { ok: false, error };
}

/** Where a range named by `id` (a foldable step or a fold in force) starts. */
function startBound(analysis: FoldAnalysis, id: string): Bound | undefined {
	const step = analysis.step(id);
	if (step && analysis.isFoldable(step)) return { index: step.start, entryId: step.id };
	const fold = analysis.fold(id);
	return fold && { index: fold.start, entryId: fold.record.firstEntryId };
}

/** Where a range named by `id` (a foldable step or a fold in force) ends. */
function endBound(analysis: FoldAnalysis, id: string): Bound | undefined {
	const step = analysis.step(id);
	if (step && analysis.isFoldable(step)) return { index: step.end, entryId: step.lastEntryId };
	const fold = analysis.fold(id);
	return fold && { index: fold.end, entryId: fold.record.lastEntryId };
}

function unknownIdError(analysis: FoldAnalysis, id: string): string {
	const step = analysis.step(id);
	const container = step && analysis.foldContaining(step);
	if (container) return `${id} is already folded into ${container.id}`;
	return `${id} is not a finished unfolded step or an active fold`;
}

/** The fold record for a range of whole units, with the descriptive counts the specification asks for. */
function recordFor(
	analysis: FoldAnalysis,
	range: IndexRange,
	ids: [string, string],
	{ summary, automatic }: FoldRequest,
): FoldRecord {
	const index = resultIndex(analysis, range);
	return {
		firstEntryId: ids[0],
		lastEntryId: ids[1],
		summary,
		steps: analysis.steps.filter((step) => contains(range, step)).length,
		foldedTokens: analysis.rawTokens(range.start, range.end),
		...(index ? { index } : {}),
		...(automatic ? { automatic } : {}),
	};
}

export function foldBalance(analysis: FoldAnalysis, range: IndexRange, summaryTokens: number): FoldBalance {
	const inContext = analysis.contextUpTo(range.end) - analysis.contextUpTo(range.start - 1);
	return {
		removedTokens: inContext - analysis.keptTokens(range.start, range.end),
		summaryTokens,
		tailTokens: analysis.contextFrom(range.end + 1),
	};
}

/** Whether a fold with this balance makes the next request smaller and saves at least the tail it re-sends. */
export function paysOff(balance: FoldBalance): boolean {
	const saved = balance.removedTokens - balance.summaryTokens;
	return saved > 0 && balance.tailTokens <= saved;
}

export const WAIT_FOR_REMINDER = "Nothing can be folded yet. Continue with the task until a context reminder arrives.";

function guardError(to: string, balance: FoldBalance): string {
	const { removedTokens, summaryTokens, tailTokens } = balance;
	const saved = removedTokens - summaryTokens;
	if (saved <= 0) {
		return (
			`the fold would not shrink the context: it removes about ${removedTokens} tokens but its summary adds about ` +
			`${summaryTokens}; the context after a fold is re-sent without the prompt cache`
		);
	}
	return (
		`the fold saves about ${saved} tokens (it removes about ${removedTokens}, its summary adds about ${summaryTokens}) ` +
		`but leaves about ${tailTokens} tokens after ${to}, and everything after a fold is re-sent without the prompt cache`
	);
}

/** The default's end includes the reminder delivered immediately after that step, if present. */
export function defaultEnd(step: Step): Bound {
	const reminder = step.trailingReminder;
	return reminder ? { index: reminder.index, entryId: reminder.id } : { index: step.end, entryId: step.lastEntryId };
}

function checkFold(analysis: FoldAnalysis, request: FoldRequest): PlanResult<PlannedFold> {
	const { from, to, automatic } = request;
	const oldest = analysis.firstFoldable;
	const newest = analysis.lastFoldable;
	if (oldest === undefined || newest === undefined) return failure("no finished steps to fold yet");

	const startId = from ?? oldest.id;
	const endId = to ?? newest.id;
	const first = startBound(analysis, startId);
	if (first === undefined) return failure(unknownIdError(analysis, startId));
	const endStep = to === undefined ? newest : automatic && analysis.step(to);
	const last = endStep ? defaultEnd(endStep) : endBound(analysis, endId);
	if (last === undefined) return failure(unknownIdError(analysis, endId));
	const range: IndexRange = { start: first.index, end: last.index };
	if (range.start > range.end) return failure(`${startId} comes after ${endId}`);

	const preceding = analysis.foldBefore(oldest.start);
	const extended = preceding?.start === range.start ? preceding : undefined;
	if (range.start !== oldest.start && extended === undefined) {
		return failure(`folds go in order: start at ${oldest.id}, the oldest unfolded step`);
	}
	// An unusual history can interleave a tool result with another step, which makes that cut unsafe.
	const separated = analysis.crossingAt(range.start) ?? analysis.crossingAt(range.end + 1);
	if (separated !== undefined) return failure(`the range separates tool call ${separated} from its result`);

	const record = recordFor(analysis, range, [first.entryId, last.entryId], request);
	const balance = foldBalance(analysis, range, foldMessageTokenBound(record));
	if (!paysOff(balance)) return failure(guardError(endId, balance));
	return {
		ok: true,
		plan: {
			customType: FOLD_ENTRY_TYPE,
			data: record,
			extendsFoldId: extended?.id,
			rewrittenTokens: analysis.keptTokens(range.start, range.end) + balance.tailTokens,
		},
	};
}

/** Validate the requested range and only suggest a retry if the same summary passes with the defaults. */
export function planFold(input: FoldInput, request: FoldRequest): PlanResult<PlannedFold> {
	const analysis = toAnalysis(input);
	const { from, to } = request;
	const trimmed = request.summary.trim();
	if (trimmed === "") {
		const advice = analysis.firstFoldable
			? 'Call context_fold again with action "fold" and a summary.'
			: WAIT_FOR_REMINDER;
		return failure(`summary must not be empty: it is all that remains of the folded steps. ${advice}`);
	}
	const result = checkFold(analysis, { ...request, summary: trimmed });
	if (result.ok) return result;
	const retry = (from !== undefined || to !== undefined) && checkFold(analysis, { summary: trimmed }).ok;
	const advice = retry
		? 'Use context_fold with action "fold" and this summary, omitting "from" and "to".'
		: WAIT_FOR_REMINDER;
	return failure(`${result.error}. ${advice}`);
}

export function findActiveFold(analysis: FoldAnalysis, foldId: string): PlanResult<ActiveFold> {
	const fold = analysis.fold(foldId);
	if (fold !== undefined) return { ok: true, plan: fold };
	const ids = analysis.folds.map((candidate) => candidate.id);
	const inForce = ids.length > 0 ? `The folds in force are ${ids.join(", ")}.` : "No fold is in force.";
	return failure(`${foldId} is not a fold in force. ${inForce}`);
}

/** Checks an unfold request: the fold must be in force. */
export function planUnfold(input: FoldInput, foldId: string): PlanResult<PlannedUnfold> {
	const analysis = toAnalysis(input);
	const active = findActiveFold(analysis, foldId);
	if (!active.ok) return active;
	const fold = active.plan;
	const restored = [...analysis.folds.filter((candidate) => candidate !== fold), ...fold.covered];
	const last = analysis.branch.length - 1;
	const rewrittenTokens = analysis.contextUpTo(last, restored) - analysis.contextUpTo(fold.start - 1, restored);
	return { ok: true, plan: { customType: UNFOLD_ENTRY_TYPE, data: { foldId }, rewrittenTokens } };
}
