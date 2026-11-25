import { type FoldAnalysis, type FoldInput, type IndexRange, type Step, toAnalysis } from "./folds.ts";
import { foldMessageTokenBound } from "./message.ts";
import { foldBalance, guardedEnd, PAYBACK_NOTE } from "./plan.ts";

/** How full the context is: estimated tokens of the live messages and the model's window (0 = unknown). */
export interface ContextFill {
	tokens: number;
	contextWindow: number;
}

function fillLine(fill: ContextFill): string {
	if (fill.contextWindow <= 0) return `Context: about ${fill.tokens} tokens.`;
	const percent = Math.floor((fill.tokens * 100) / fill.contextWindow);
	return `Context: about ${fill.tokens} of ${fill.contextWindow} tokens (${percent}%).`;
}

function startLine(analysis: FoldAnalysis, oldest: Step): string {
	const preceding = analysis.foldBefore(oldest.start);
	if (preceding) return `The next fold starts at ${oldest.id}, or at fold ${preceding.id} to extend it.`;
	return `The next fold starts at ${oldest.id}.`;
}

/** The bound of a summary message over `range` with an empty summary: the room the header alone takes. */
function headerTokens(analysis: FoldAnalysis, range: IndexRange): number {
	return foldMessageTokenBound({
		firstEntryId: "",
		lastEntryId: "",
		summary: "",
		steps: analysis.steps.length,
		foldedTokens: analysis.rawTokens(range.start, range.end),
	});
}

/** The guard in numbers: what a fold from the next start removes, what it leaves behind, the room for a summary. */
function reachLine(analysis: FoldAnalysis, oldest: Step): string {
	const foldStart = oldest.start;
	const reach = guardedEnd(analysis, foldStart, foldStart, (range) => headerTokens(analysis, range));
	const end = reach ?? analysis.lastFoldable ?? oldest;
	const range = { start: foldStart, end: end.end };
	const { removedTokens, tailTokens } = foldBalance(analysis, range, 0);
	if (reach === undefined) {
		return (
			`A fold from ${oldest.id} is not accepted yet: even up to ${end.id} it would remove about ${removedTokens} ` +
			`tokens and leave about ${tailTokens} after it, which are re-sent without the prompt cache.`
		);
	}
	const minimum =
		`A fold from ${oldest.id} must reach at least ${reach.id}: it then removes about ${removedTokens} tokens and ` +
		`leaves about ${tailTokens} after it, which are re-sent without the prompt cache, so its summary message may ` +
		`take at most about ${removedTokens - tailTokens} tokens.`;
	const newest = analysis.lastFoldable;
	if (newest === undefined || newest.end <= reach.end) return minimum;
	const newestTail = foldBalance(analysis, { start: foldStart, end: newest.end }, 0).tailTokens;
	return (
		`${minimum} Up to ${newest.id}, the newest finished step, it leaves about ${newestTail}; prefer that: ` +
		`${PAYBACK_NOTE}.`
	);
}

/** The text of the `status` action. */
export function foldStatus(input: FoldInput, fill: ContextFill): string {
	const analysis = toAnalysis(input);
	const lines = [fillLine(fill)];
	const foldable = analysis.foldable;
	const oldest = foldable[0];
	if (oldest === undefined) {
		lines.push("No finished steps to fold.");
	} else {
		lines.push(`Foldable steps, oldest first (${foldable.length}):`);
		for (const step of foldable) lines.push(`- ${step.id} ~${step.tokens} tokens: ${step.preview}`);
		lines.push(startLine(analysis, oldest), reachLine(analysis, oldest));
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
