import { type FoldAnalysis, type FoldInput, type IndexRange, type Step, toAnalysis } from "./folds.ts";
import { foldMessageTokenBound } from "./message.ts";
import { defaultEnd, foldBalance, paysOff, WAIT_FOR_REMINDER } from "./plan.ts";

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

function defaultLine(analysis: FoldAnalysis, oldest: Step, newest: Step): string {
	const range = { start: oldest.start, end: defaultEnd(newest).index };
	const balance = foldBalance(analysis, range, headerTokens(analysis, range));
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
export function foldStatus(input: FoldInput, fill: ContextFill): string {
	const analysis = toAnalysis(input);
	const lines = [fillLine(fill)];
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
