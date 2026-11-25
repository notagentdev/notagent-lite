import { type FoldInput, toAnalysis } from "./folds.ts";

/**
 * Unfolded finished work, in tokens, that earns a reminder to fold. Asking on growth rather than on fill
 * keeps folds few and large: every fold re-sends what follows it without the prompt cache. Capped at a
 * quarter of the window so a small window still hears it well before compaction.
 */
const REMINDER_GROWTH_TOKENS = 50_000;

function growthThreshold(contextWindow: number): number {
	return contextWindow > 0 ? Math.min(REMINDER_GROWTH_TOKENS, Math.floor(contextWindow / 4)) : REMINDER_GROWTH_TOKENS;
}

/**
 * The reminder to fold that is due before the next request, or undefined. `contextTokens` is the measured
 * size of the context about to be sent, `contextWindow` the model's window (0 = unknown). The runtime
 * appends the text as a hidden `context_fold_reminder` custom message at the branch tail and sends it with
 * the same request; that entry is what later calls read back as the watermark (see
 * {@link FoldAnalysis.watermark}). Mass counts the foldable steps as the context holds them, after edits.
 */
export function reminder(input: FoldInput, contextTokens: number, contextWindow: number): string | undefined {
	const threshold = growthThreshold(contextWindow);
	// The unfolded work is part of the context, so a smaller context cannot hold enough of it.
	if (contextTokens < threshold) return undefined;
	const analysis = toAnalysis(input);
	const first = analysis.firstFoldable;
	if (first === undefined) return undefined;
	const mass = analysis.foldableMass;
	// Less unfolded work than at the mark means a fold answered it.
	const reminded = mass < analysis.watermark ? 0 : analysis.watermark;
	if (mass < reminded + threshold) return undefined;
	// The assistant response to this request will make the current newest step foldable.
	const newest = analysis.steps.at(-1);
	if (newest === undefined || newest.hidden) return undefined;
	const count = analysis.foldableCount + 1;
	const coveredMass = mass + newest.tokens;
	return (
		`[Context reminder: ${count} finished step(s), about ${coveredMass} tokens, from "${first.id}" through "${newest.id}". ` +
		'Call context_fold with action "fold" and a summary to fold all of them. Omit "from" and "to". ' +
		"Keep paths, exact values, decisions and their reasons, and open problems in the summary.]"
	);
}
