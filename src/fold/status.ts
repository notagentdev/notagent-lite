import type { SessionEntry } from "../session/types.ts";
import { analyzeBranch, type BranchFolds, type FoldStart, nextFoldStart, tokenLedger } from "./folds.ts";
import { foldBalance, guardedEnd } from "./plan.ts";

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

function startLine(start: FoldStart): string {
	if (start.precedingFold) {
		return `The next fold starts at ${start.step.id}, or at fold ${start.precedingFold.id} to extend it.`;
	}
	return `The next fold starts at ${start.step.id}.`;
}

/**
 * The tail guard in numbers: a fold from the next start must fold at least as much as it leaves after it,
 * because what follows a fold is re-sent without the prompt cache.
 */
function reachLine(view: BranchFolds, start: FoldStart): string {
	const ledger = tokenLedger(view);
	const foldStart = start.step.start;
	const reach = guardedEnd(view, ledger, foldStart, foldStart);
	if (reach === undefined) {
		const last = view.foldable.at(-1) ?? start.step;
		const balance = foldBalance(ledger, { start: foldStart, end: last.end });
		return (
			`A fold from ${start.step.id} is not accepted yet: even up to ${last.id} it would fold about ` +
			`${balance.foldedTokens} tokens and leave about ${balance.tailTokens} after it, which are re-sent without the prompt cache.`
		);
	}
	const balance = foldBalance(ledger, { start: foldStart, end: reach.end });
	return (
		`A fold from ${start.step.id} must reach at least ${reach.id}: it then folds about ${balance.foldedTokens} ` +
		`tokens and leaves about ${balance.tailTokens} after it, which are re-sent without the prompt cache.`
	);
}

/** The text of the `status` action. */
export function foldStatus(branch: readonly SessionEntry[], fill: ContextFill): string {
	const view = analyzeBranch(branch);
	const lines = [fillLine(fill)];
	const start = nextFoldStart(view);
	if (start === undefined) {
		lines.push("No finished steps to fold.");
	} else {
		lines.push(`Foldable steps, oldest first (${view.foldable.length}):`);
		for (const step of view.foldable) lines.push(`- ${step.id} ~${step.tokens} tokens: ${step.preview}`);
		lines.push(startLine(start), reachLine(view, start));
	}
	if (view.folds.length > 0) {
		lines.push(`Folds in force (${view.folds.length}):`);
		for (const fold of view.folds) {
			const firstLine = fold.record.summary.split("\n")[0] ?? "";
			lines.push(`- ${fold.id} ${fold.record.steps} step(s), ~${fold.record.foldedTokens} tokens folded: ${firstLine}`);
		}
	}
	return lines.join("\n");
}
