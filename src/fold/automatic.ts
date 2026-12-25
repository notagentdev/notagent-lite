import {
	contains,
	type FoldAnalysis,
	type FoldInput,
	type IndexRange,
	normalizeWhitespace,
	toAnalysis,
} from "./folds.ts";
import { defaultEnd, type PlannedFold, planFold } from "./plan.ts";
import { foldingDue, growthThreshold } from "./reminder.ts";
import { clip } from "./result-index.ts";

/** The share of the reminder threshold that stays verbatim: the newest work, which is still in use. */
const KEPT_SHARE = 1 / 5;
/** Characters kept of what the model wrote in one step, and in all steps of the fold together. */
const NOTE_LENGTH = 500;
const NOTES_LENGTH = 12_000;

/** The newest steps that together reach `keep` tokens stay in the context; the fold ends right before them. */
function foldEnd(analysis: FoldAnalysis, keep: number) {
	let kept = 0;
	for (const step of analysis.foldable.toReversed()) {
		if (kept >= keep) return step;
		kept += step.tokens;
	}
	return undefined;
}

/** What the model wrote between its calls, one line per step, without steps that `carried` folds cover. */
function stepNotes(analysis: FoldAnalysis, range: IndexRange, carried: readonly IndexRange[]): string[] {
	const notes: string[] = [];
	for (const step of analysis.steps) {
		if (!contains(range, step) || carried.some((fold) => contains(fold, step))) continue;
		for (const message of analysis.messagesAt(step.start)) {
			if (message.role !== "assistant") continue;
			const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join(" ");
			const note = clip(normalizeWhitespace(text), NOTE_LENGTH);
			if (note !== "") notes.push(`- ${note}`);
		}
	}
	return notes;
}

/** The newest notes that fit the limit, with a line that counts the ones left out. */
function newestNotes(notes: readonly string[]): string[] {
	let length = 0;
	const first = notes.findLastIndex((note) => {
		length += note.length;
		return length > NOTES_LENGTH;
	});
	return first < 0 ? [...notes] : [`(${first + 1} earlier note(s) left out)`, ...notes.slice(first + 1)];
}

/** The paths successful `edit` and `write` calls in the range changed, also the calls a code mode script made. */
function changedFiles(analysis: FoldAnalysis, range: IndexRange): string[] {
	const files = new Set<string>();
	const add = (name: string, args: Record<string, unknown> | undefined) => {
		if ((name === "edit" || name === "write") && typeof args?.path === "string") files.add(args.path);
	};
	for (let index = range.start; index <= range.end; index++) {
		for (const message of analysis.messagesAt(index)) {
			if (message.role !== "toolResult") continue;
			if (!message.isError) add(message.toolName, analysis.callOf(message.toolCallId)?.arguments);
			for (const call of message.nestedCalls?.calls ?? []) if (call.status === "ok") add(call.name, call.arguments);
		}
	}
	return [...files];
}

/**
 * The text that stands in for a summary nobody wrote. It takes no model request: the summaries of folds the
 * range covers, then the model's own words from the steps, then the files it changed.
 */
function automaticSummary(analysis: FoldAnalysis, range: IndexRange): string {
	const carried = analysis.folds.filter((fold) => contains(range, fold));
	const notes = newestNotes(stepNotes(analysis, range, carried));
	const files = changedFiles(analysis, range);
	return [
		"Folded automatically because the context reminder went unanswered. No summary was written.",
		...carried.map((fold) => fold.record.summary),
		notes.length > 0 ? ["What you wrote during these steps, oldest first:", ...notes].join("\n") : "",
		files.length > 0 ? `Files changed with edit or write: ${files.join(", ")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
}

/**
 * The fold the runtime makes on its own, or undefined. It is due where a second reminder would be: the model
 * was reminded, neither folded nor unfolded since, and the unfolded work grew by the threshold once more. It
 * covers everything from the oldest unfolded step except the newest work, and it passes the same checks as a
 * fold the model asks for.
 */
export function automaticFold(input: FoldInput, contextTokens: number, contextWindow: number): PlannedFold | undefined {
	const analysis = toAnalysis(input);
	const first = analysis.firstFoldable;
	if (first === undefined || !analysis.reminderStanding) return undefined;
	if (!foldingDue(analysis, contextTokens, contextWindow)) return undefined;
	const end = foldEnd(analysis, growthThreshold(contextWindow) * KEPT_SHARE);
	if (end === undefined) return undefined;
	const range = { start: first.start, end: defaultEnd(end).index };
	const result = planFold(analysis, { to: end.id, summary: automaticSummary(analysis, range), automatic: true });
	return result.ok ? result.plan : undefined;
}
