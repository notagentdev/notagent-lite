import type { SessionEntry } from "../session/types.ts";
import { analyzeBranch, type BranchFolds, type Step } from "./folds.ts";
import { FOLD_REMINDER_TYPE, readFoldRecord, readUnfoldTarget } from "./records.ts";

/**
 * Unfolded finished work, in tokens, that earns a reminder to fold. Asking on growth rather than on fill
 * keeps folds few and large: every fold re-sends what follows it without the prompt cache. Capped at a
 * quarter of the window so a small window still hears it well before compaction.
 */
const REMINDER_GROWTH_TOKENS = 50_000;

function growthThreshold(contextWindow: number): number {
	return contextWindow > 0 ? Math.min(REMINDER_GROWTH_TOKENS, Math.floor(contextWindow / 4)) : REMINDER_GROWTH_TOKENS;
}

function totalTokens(steps: readonly Step[]): number {
	return steps.reduce((total, step) => total + step.tokens, 0);
}

/**
 * The foldable mass at the last reminder, recovered from the branch instead of process memory, so resume
 * and branch changes need no special case. Only entries after the newest compaction count. The newest of
 * these events decides: a standing reminder sets the mark to the mass foldable when it was appended; an
 * unfold sets it to the mass foldable right after it, so taking a fold back does not immediately ask to
 * fold it again; a fold resets it to zero, because the reminder text counts growth since the last fold.
 */
function watermark({ branch, first }: BranchFolds): number {
	for (let index = branch.length - 1; index >= first; index--) {
		const entry = branch[index];
		if (entry === undefined) continue;
		if (readFoldRecord(entry) !== undefined) return 0;
		const reminded = entry.type === "custom_message" && entry.customType === FOLD_REMINDER_TYPE;
		if (reminded || readUnfoldTarget(entry) !== undefined) {
			return totalTokens(analyzeBranch(branch.slice(0, index + 1)).foldable);
		}
	}
	return 0;
}

/**
 * The reminder to fold that is due before the next request, or undefined. `contextTokens` is the measured
 * size of the context about to be sent, `contextWindow` the model's window (0 = unknown). The runtime
 * appends the text as a hidden `context_fold_reminder` custom message at the branch tail and sends it with
 * the same request; that entry is what later calls read back as the watermark.
 */
export function reminder(
	branch: readonly SessionEntry[],
	contextTokens: number,
	contextWindow: number,
): string | undefined {
	const threshold = growthThreshold(contextWindow);
	// The unfolded work is part of the context, so a smaller context cannot hold enough of it.
	if (contextTokens < threshold) return undefined;
	const view = analyzeBranch(branch);
	const foldable = view.foldable;
	const first = foldable[0];
	const last = foldable.at(-1);
	if (first === undefined || last === undefined) return undefined;
	const mass = totalTokens(foldable);
	const mark = watermark(view);
	// Less unfolded work than at the mark means a fold answered it.
	const reminded = mass < mark ? 0 : mark;
	if (mass < reminded + threshold) return undefined;
	return (
		`[Context reminder: ${foldable.length} finished step(s), about ${mass} tokens, have built up since the last fold. ` +
		`Fold what the task no longer needs verbatim into one summary: context_fold with action "fold", from "${first.id}" ` +
		`up to at most "${last.id}". Keep in the summary what later work still needs: paths, exact values, decisions, open problems.]`
	);
}
