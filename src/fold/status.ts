import { type FoldAnalysis, type FoldInput, type IndexRange, type Step, toAnalysis } from "./folds.ts";
import { foldMessageTokenBound } from "./message.ts";
import { defaultEnd, foldBalance, paysOff, WAIT_FOR_REMINDER } from "./plan.ts";
import { resultIndex } from "./result-index.ts";

function startLine(analysis: FoldAnalysis, oldest: Step): string {
	const preceding = analysis.foldBefore(oldest.start);
	if (preceding) return `The next fold starts at ${oldest.id}, or at fold ${preceding.id} to extend it.`;
	return `The next fold starts at ${oldest.id}.`;
}

/** The bound of a summary message over `range` with an empty summary: the header and the list of results. */
function frameTokens(analysis: FoldAnalysis, range: IndexRange): number {
	return foldMessageTokenBound({
		firstEntryId: "",
		lastEntryId: "",
		summary: "",
		steps: analysis.steps.length,
		foldedTokens: analysis.rawTokens(range.start, range.end),
		index: resultIndex(analysis, range),
	});
}

function defaultLine(analysis: FoldAnalysis, oldest: Step, newest: Step): string {
	const range = { start: oldest.start, end: defaultEnd(newest).index };
	const balance = foldBalance(analysis, range, frameTokens(analysis, range));
	const target = `The default fold ends at ${newest.id}, the newest finished step.`;
	if (
		analysis.crossingAt(range.start) !== undefined ||
		analysis.crossingAt(range.end + 1) !== undefined ||
		!paysOff(balance)
	) {
		return `${target} ${WAIT_FOR_REMINDER}`;
	}
	return (
		`${target} Omit "from" and "to". The fold removes about ${balance.removedTokens} tokens and leaves ` +
		`about ${balance.tailTokens} after it to re-send without the prompt cache.`
	);
}

/** The text of the `status` action. */
export function foldStatus(input: FoldInput, tokens: number): string {
	const analysis = toAnalysis(input);
	const lines = [`Context: about ${tokens} tokens.`];
	const foldable = analysis.foldable;
	const oldest = foldable[0];
	const newest = foldable.at(-1);
	if (oldest === undefined || newest === undefined) {
		lines.push("No finished steps to fold.");
	} else {
		lines.push(`Foldable steps, oldest first (${foldable.length}):`);
		for (const step of foldable) lines.push(`- ${step.id} ~${step.tokens} tokens: ${step.preview}`);
		lines.push(startLine(analysis, oldest), defaultLine(analysis, oldest, newest));
	}
	if (analysis.folds.length > 0) {
		lines.push(`Folds in force (${analysis.folds.length}):`);
		for (const fold of analysis.folds) {
			const firstLine = fold.record.summary.split("\n")[0] ?? "";
			lines.push(`- ${fold.id} ${fold.record.steps} step(s), ~${fold.record.foldedTokens} tokens folded: ${firstLine}`);
		}
	}
	return lines.join("\n");
}
