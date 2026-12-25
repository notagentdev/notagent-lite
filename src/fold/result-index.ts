import { estimateTokens } from "../session/index.ts";
import { type FoldAnalysis, type IndexRange, normalizeWhitespace } from "./folds.ts";

/** Results below this size are not listed. A line takes up to 30 tokens, and every later request carries it. */
const MIN_LISTED_TOKENS = 200;
/** Lines an index holds at most: about 1,200 tokens. A fold of more calls lists the largest results. */
const MAX_LISTED_RESULTS = 40;
/** Characters of a call's arguments a line shows. */
const ARGUMENTS_LENGTH = 80;

export function clip(text: string, length: number): string {
	const characters = Array.from(text);
	return characters.length <= length ? text : `${characters.slice(0, length - 1).join("")}…`;
}

/** The scalar arguments of a call on one line: strings as they are, numbers and booleans with their name. */
function describeArguments(args: Record<string, unknown>): string {
	const parts = Object.entries(args).flatMap(([name, value]) => {
		// A written file or a script can be long; its start is enough for one line.
		if (typeof value === "string") return [value.slice(0, 4 * ARGUMENTS_LENGTH)];
		return typeof value === "number" || typeof value === "boolean" ? [`${name}=${value}`] : [];
	});
	return clip(normalizeWhitespace(parts.join(" ")), ARGUMENTS_LENGTH);
}

/**
 * The list a fold carries below its summary: one line per folded tool result, so the model can fetch exactly
 * the result its summary left out. The text is stored in the fold record, which keeps the summary message a
 * pure function of the record. Results a context edit removed are not listed, and neither are the tool's own
 * exchanges. Undefined when nothing in the range is worth a line.
 */
export function resultIndex(analysis: FoldAnalysis, range: IndexRange): string | undefined {
	const results: { line: string; tokens: number; position: number }[] = [];
	for (let position = range.start; position <= range.end; position++) {
		for (const message of analysis.messagesAt(position)) {
			if (message.role !== "toolResult" || message.toolName === "context_fold") continue;
			// The size of what `read` returns: a packed result is short in the context and long in the session.
			const entry = analysis.branch[position];
			const tokens = estimateTokens(entry?.type === "message" ? entry.message : message);
			const args = describeArguments(analysis.callOf(message.toolCallId)?.arguments ?? {});
			const words = [entry?.id, message.toolName, args, `~${tokens}`, message.isError ? "error" : ""];
			results.push({ line: `- ${words.filter(Boolean).join(" ")}`, tokens, position });
		}
	}
	const listed = results
		.filter(({ tokens }) => tokens >= MIN_LISTED_TOKENS)
		.sort((a, b) => b.tokens - a.tokens)
		.slice(0, MAX_LISTED_RESULTS)
		.sort((a, b) => a.position - b.position);
	if (listed.length === 0) return undefined;
	const lines = [
		'Folded results (id, tool, arguments, ~tokens). context_fold with action "read" and entry_id returns one:',
		...listed.map(({ line }) => line),
	];
	const omitted = results.length - listed.length;
	if (omitted > 0) lines.push(`${omitted} more, smaller result(s) are not listed; action "search" finds them.`);
	return lines.join("\n");
}
