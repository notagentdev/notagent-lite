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
	from: string;
	to: string;
	summary: string;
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
	if (container) return `${id} is already folded into ${container.id}; name the fold instead, or unfold it first`;
	return (
		`${id} is not a foldable step or an active fold; list them with action "status". ` +
		"The newest step, the one making this call, cannot be folded."
	);
}

/** The fold record for a range of whole units, with the descriptive counts the specification asks for. */
function recordFor(analysis: FoldAnalysis, range: IndexRange, ids: [string, string], summary: string): FoldRecord {
	return {
		firstEntryId: ids[0],
		lastEntryId: ids[1],
		summary,
		steps: analysis.steps.filter((step) => contains(range, step)).length,
		foldedTokens: analysis.rawTokens(range.start, range.end),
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

/**
 * The oldest unit (foldable step or fold) starting at or after `searchFrom` that a fold from `foldStart` must
 * reach to pay off, given the size of its summary message, or undefined when no finished unit is far enough.
 */
export function guardedEnd(
	analysis: FoldAnalysis,
	foldStart: number,
	searchFrom: number,
	summaryTokens: (range: IndexRange) => number,
): Step | ActiveFold | undefined {
	return analysis.unitsFrom(searchFrom).find((unit) => {
		const range = { start: foldStart, end: unit.end };
		return paysOff(foldBalance(analysis, range, summaryTokens(range)));
	});
}

/**
 * Why a fold should reach the newest finished step rather than the guard's minimum: on Anthropic's prices a
 * re-sent token is written to the cache at 1.25 and a saved one would have been read at 0.1, so a fold that
 * re-sends as much as it removes pays back only after about twelve later requests (measured in
 * test/cache/chr.test.ts and docs/cache-hit-rate.md); one up to the newest finished step re-sends almost nothing
 * and is paid back once the fold call's own request is, two or three requests later.
 */
export const PAYBACK_NOTE =
	"a fold that re-sends as much as it removes pays that back only after about twelve more requests, " +
	"one up to the newest finished step after two or three";

/** Where a refused fold should reach: the guard's minimum, and the newest finished step if that is further. */
function reachAdvice(reach: Step | ActiveFold, newest: Step | undefined): string {
	if (newest === undefined || newest.end <= reach.end) return `extend it to ${reach.id}, the newest finished step`;
	return `extend it to at least ${reach.id}, better to ${newest.id}, the newest finished step (${PAYBACK_NOTE})`;
}

function guardError(
	to: string,
	balance: FoldBalance,
	reach: Step | ActiveFold | undefined,
	newest: Step | undefined,
): string {
	const { removedTokens, summaryTokens, tailTokens } = balance;
	const saved = removedTokens - summaryTokens;
	const later = reach
		? reachAdvice(reach, newest)
		: "no finished step reaches far enough yet, so fold later, when more finished work is behind you";
	if (saved <= 0) {
		return (
			`the fold would not shrink the context: it removes about ${removedTokens} tokens but its summary adds about ` +
			`${summaryTokens}; write a shorter summary or ${later}`
		);
	}
	return (
		`the fold saves about ${saved} tokens (it removes about ${removedTokens}, its summary adds about ${summaryTokens}) ` +
		`but leaves about ${tailTokens} tokens after ${to}, and everything after a fold is re-sent without the prompt ` +
		`cache; ${later}`
	);
}

/**
 * Checks a fold request and returns the record to append, or the exact error text for the model. Order:
 * oldest unfolded step first (or the fold right before it, to extend it), whole steps and whole folds only,
 * no separated tool exchange, and the fold must pay off for the next request (see {@link paysOff}).
 */
export function planFold(input: FoldInput, request: FoldRequest): PlanResult<PlannedFold> {
	const summary = request.summary.trim();
	if (summary === "") return failure("summary must not be empty: it is all that remains of the folded steps");
	const { from, to } = request;
	const analysis = toAnalysis(input);
	const first = startBound(analysis, from);
	if (first === undefined) return failure(unknownIdError(analysis, from));
	const last = endBound(analysis, to);
	if (last === undefined) return failure(unknownIdError(analysis, to));
	const range: IndexRange = { start: first.index, end: last.index };
	if (range.start > range.end) return failure(`${from} comes after ${to}; give the older step as from`);

	const oldest = analysis.firstFoldable;
	if (oldest === undefined) return failure("no finished steps to fold yet");
	const preceding = analysis.foldBefore(oldest.start);
	const extended = preceding?.start === range.start ? preceding : undefined;
	if (range.start !== oldest.start && extended === undefined) {
		const extend = preceding ? `, or at fold ${preceding.id} to extend it` : "";
		return failure(
			`folds go in order: start at ${oldest.id}, the oldest unfolded step${extend}. ` +
				"A fold further back would re-send everything after it without the prompt cache.",
		);
	}
	// Steps keep calls with their results, but an unusual history can interleave them differently, and a
	// provider rejects a request with an orphaned half.
	const separated = analysis.crossingAt(range.start) ?? analysis.crossingAt(range.end + 1);
	if (separated !== undefined) {
		return failure(`the range separates tool call ${separated} from its result; include both or neither`);
	}

	const record = recordFor(analysis, range, [first.entryId, last.entryId], summary);
	const balance = foldBalance(analysis, range, foldMessageTokenBound(record));
	if (!paysOff(balance)) {
		const summaryFor = (candidate: IndexRange) =>
			foldMessageTokenBound(recordFor(analysis, candidate, [first.entryId, last.entryId], summary));
		const reach = guardedEnd(analysis, range.start, range.end + 1, summaryFor);
		return failure(guardError(to, balance, reach, analysis.lastFoldable));
	}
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

/** Checks an unfold request: the fold must be in force. */
export function planUnfold(input: FoldInput, foldId: string): PlanResult<PlannedUnfold> {
	const analysis = toAnalysis(input);
	const fold = analysis.fold(foldId);
	if (fold === undefined) return failure(`${foldId} is not a fold in force; list them with action "status"`);
	const restored = [...analysis.folds.filter((candidate) => candidate !== fold), ...fold.covered];
	const last = analysis.branch.length - 1;
	const rewrittenTokens = analysis.contextUpTo(last, restored) - analysis.contextUpTo(fold.start - 1, restored);
	return { ok: true, plan: { customType: UNFOLD_ENTRY_TYPE, data: { foldId }, rewrittenTokens } };
}
