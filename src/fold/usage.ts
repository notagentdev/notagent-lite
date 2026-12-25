import type { Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "../session/index.ts";
import { type FoldAnalysis, type FoldInput, toAnalysis } from "./folds.ts";

/**
 * The estimated size of the context now, anchored on the provider usage reported for the assistant entry
 * `assistantEntryId`. That usage measured the prompt as it was sent, with the folds in force at the time; only
 * what changed since is corrected: folds and unfolds recorded after that request (as the difference between
 * the entries up to the assistant now and then), plus everything appended after it. A fold that already took
 * effect before the request is therefore never subtracted twice.
 *
 * Returns undefined when the usage cannot anchor an estimate: the entry is not on the branch, lies before the
 * newest compaction, or the usage reports no tokens. The caller then estimates the whole request itself.
 */
export function contextTokensSinceUsage(input: FoldInput, assistantEntryId: string, usage: Usage): number | undefined {
	const analysis = toAnalysis(input);
	const index = analysis.indexOf(assistantEntryId);
	const reported = calculateContextTokens(usage);
	if (index === undefined || index < analysis.first || reported <= 0) return undefined;
	const tail = analysis.contextFrom(index + 1);
	return Math.max(0, reported + tail + foldTokenCorrection(analysis, index));
}

/** Correct only folds and context edits written after the usage-bearing response. */
export function foldTokenCorrection(analysis: FoldAnalysis, assistantIndex: number): number {
	return (
		analysis.contextUpTo(assistantIndex) -
		analysis.contextUpTo(assistantIndex, analysis.foldsBefore(assistantIndex)) -
		analysis.editedSince(assistantIndex)
	);
}
