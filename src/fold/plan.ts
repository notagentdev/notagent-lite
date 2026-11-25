import type { SessionEntry } from "../session/types.ts";
import {
	type ActiveFold,
	analyzeBranch,
	type BranchFolds,
	contains,
	contextTokensFrom,
	type IndexRange,
	isUserEntry,
	nextFoldStart,
	overlaps,
	rawTokens,
	type Step,
	separatedExchange,
	type TokenLedger,
	tokenLedger,
} from "./folds.ts";
import { FOLD_ENTRY_TYPE, type FoldRecord, UNFOLD_ENTRY_TYPE, type UnfoldRecord } from "./records.ts";

/** A fold that passed validation: the custom entry to append, and what it costs the prompt cache. */
export interface PlannedFold {
	customType: typeof FOLD_ENTRY_TYPE;
	data: FoldRecord;
	/** The fold this one extends (replaces by starting at its start), if any. */
	extendsFoldId: string | undefined;
	/**
	 * Estimated tokens after the fold's start that the next request re-sends without the prompt cache,
	 * not counting the new summary: the user messages kept inside the range and everything after it.
	 */
	rewrittenTokens: number;
}

/** An unfold that passed validation: the custom entry to append, and what it costs the prompt cache. */
export interface PlannedUnfold {
	customType: typeof UNFOLD_ENTRY_TYPE;
	data: UnfoldRecord;
	/** Estimated tokens from the fold's start on that the next request re-sends without the prompt cache. */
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

/** What a fold over `range` folds and what it leaves behind, the numbers the tail guard compares. */
interface FoldBalance {
	/** Estimated tokens of the raw entries in the range: the record's `foldedTokens`. */
	foldedTokens: number;
	/** Estimated tokens the context holds after the range, which every fold re-sends without cache. */
	tailTokens: number;
}

function failure(error: string): { ok: false; error: string } {
	return { ok: false, error };
}

/** Where a range named by `id` (a foldable step or a fold in force) starts. */
function startBound(view: BranchFolds, id: string): Bound | undefined {
	const step = view.foldable.find((candidate) => candidate.id === id);
	if (step) return { index: step.start, entryId: step.id };
	const fold = view.folds.find((candidate) => candidate.id === id);
	return fold && { index: fold.start, entryId: fold.record.firstEntryId };
}

/** Where a range named by `id` (a foldable step or a fold in force) ends. */
function endBound(view: BranchFolds, id: string): Bound | undefined {
	const step = view.foldable.find((candidate) => candidate.id === id);
	if (step) return { index: step.end, entryId: step.lastEntryId };
	const fold = view.folds.find((candidate) => candidate.id === id);
	return fold && { index: fold.end, entryId: fold.record.lastEntryId };
}

function unknownIdError(view: BranchFolds, id: string): string {
	const step = view.steps.find((candidate) => candidate.id === id);
	const container = step && view.folds.find((fold) => contains(fold, step));
	if (container) return `${id} is already folded into ${container.id}; name the fold instead, or unfold it first`;
	return (
		`${id} is not a foldable step or an active fold; list them with action "status". ` +
		"The newest step, the one making this call, cannot be folded."
	);
}

export function foldBalance(ledger: TokenLedger, range: IndexRange): FoldBalance {
	return {
		foldedTokens: rawTokens(ledger, range.start, range.end),
		tailTokens: contextTokensFrom(ledger, range.end + 1),
	};
}

/**
 * The oldest unit (foldable step or fold) starting at or after `searchFrom` that a fold from `foldStart` must
 * reach so that it folds at least as much as it leaves behind, or undefined when no finished unit reaches far
 * enough.
 */
export function guardedEnd(
	view: BranchFolds,
	ledger: TokenLedger,
	foldStart: number,
	searchFrom: number,
): Step | ActiveFold | undefined {
	const units: (Step | ActiveFold)[] = [...view.foldable, ...view.folds];
	return units
		.filter((unit) => unit.start >= searchFrom)
		.sort((a, b) => a.start - b.start)
		.find((unit) => {
			const balance = foldBalance(ledger, { start: foldStart, end: unit.end });
			return balance.tailTokens <= balance.foldedTokens;
		});
}

function tailGuardError(to: string, balance: FoldBalance, reach: Step | ActiveFold | undefined): string {
	const numbers =
		`the fold leaves about ${balance.tailTokens} tokens after ${to} but folds only about ${balance.foldedTokens}, ` +
		"and everything after a fold is re-sent without the prompt cache";
	if (reach) return `${numbers}; extend it to at least ${reach.id}`;
	return `${numbers}; no finished step reaches far enough yet, so fold later, when more finished work is behind you`;
}

/**
 * Checks a fold request against `branch` (root to leaf) and returns the record to append, or the exact
 * error text for the model. Order: oldest unfolded step first (or the fold right before it, to extend it),
 * whole steps and whole folds only, no separated tool exchange, and a fold must fold at least as much as the
 * unfolded tail it leaves behind, because that tail is re-sent without the prompt cache.
 */
export function planFold(branch: readonly SessionEntry[], request: FoldRequest): PlanResult<PlannedFold> {
	const summary = request.summary.trim();
	if (summary === "") return failure("summary must not be empty: it is all that remains of the folded steps");
	const { from, to } = request;
	const view = analyzeBranch(branch);
	const first = startBound(view, from);
	if (first === undefined) return failure(unknownIdError(view, from));
	const last = endBound(view, to);
	if (last === undefined) return failure(unknownIdError(view, to));
	const range: IndexRange = { start: first.index, end: last.index };
	if (range.start > range.end) return failure(`${from} comes after ${to}; give the older step as from`);

	const next = nextFoldStart(view);
	if (next === undefined) return failure("no finished steps to fold yet");
	const extended = next.precedingFold?.start === range.start ? next.precedingFold : undefined;
	if (range.start !== next.step.start && extended === undefined) {
		const extend = next.precedingFold ? `, or at fold ${next.precedingFold.id} to extend it` : "";
		return failure(
			`folds go in order: start at ${next.step.id}, the oldest unfolded step${extend}. ` +
				"A fold further back would re-send everything after it without the prompt cache.",
		);
	}
	const cut = view.folds.find((fold) => overlaps(fold, range) && !contains(range, fold));
	if (cut) return failure(`the range cuts through fold ${cut.id}; include all of it or none of it`);
	const coveredSteps = view.steps.filter((step) => contains(range, step));
	const innerFolds = view.folds.filter((fold) => contains(range, fold));
	if (coveredSteps.length === 0 && innerFolds.length === 0) return failure("the range contains nothing to fold");
	// Steps keep calls with their results, but an unusual history can interleave them differently, and a
	// provider rejects a request with an orphaned half.
	const separated = separatedExchange(view.exchanges, range);
	if (separated !== undefined) {
		return failure(`the range separates tool call ${separated.toolCallId} from its result; include both or neither`);
	}

	const ledger = tokenLedger(view);
	const balance = foldBalance(ledger, range);
	if (balance.tailTokens > balance.foldedTokens) {
		return failure(tailGuardError(to, balance, guardedEnd(view, ledger, range.start, range.end + 1)));
	}
	const keptUserTokens = view.branch
		.slice(range.start, range.end + 1)
		.reduce((total, entry, offset) => total + (isUserEntry(entry) ? (view.tokens[range.start + offset] ?? 0) : 0), 0);
	return {
		ok: true,
		plan: {
			customType: FOLD_ENTRY_TYPE,
			data: {
				firstEntryId: first.entryId,
				lastEntryId: last.entryId,
				summary,
				steps: coveredSteps.length,
				foldedTokens: balance.foldedTokens,
			},
			extendsFoldId: extended?.id,
			rewrittenTokens: keptUserTokens + balance.tailTokens,
		},
	};
}

/** Checks an unfold request: the fold must be in force on `branch`. */
export function planUnfold(branch: readonly SessionEntry[], foldId: string): PlanResult<PlannedUnfold> {
	const fold = analyzeBranch(branch).folds.find((candidate) => candidate.id === foldId);
	if (fold === undefined) return failure(`${foldId} is not a fold in force; list them with action "status"`);
	const rewrittenTokens = contextTokensFrom(tokenLedger(analyzeBranch(branch, foldId)), fold.start);
	return { ok: true, plan: { customType: UNFOLD_ENTRY_TYPE, data: { foldId }, rewrittenTokens } };
}
