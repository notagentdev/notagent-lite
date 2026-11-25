import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessionEntryToContextMessages } from "../session/index.ts";
import type { SessionEntry } from "../session/types.ts";
import { analyzeBranch } from "./folds.ts";

/** One place a search matched inside a fold. */
export interface FoldHit {
	foldId: string;
	entryId: string;
	snippet: string;
}

/** Matches a search returns at most, so one broad query cannot flood the context. */
export const FOLD_SEARCH_LIMIT = 20;
/** Characters of context kept on either side of a match. */
const SNIPPET_RADIUS = 80;
const IGNORED_FIELDS = new Set(["id", "timestamp", "toolCallId"]);

function collectStrings(value: unknown, out: string[]): void {
	if (typeof value === "string") {
		out.push(value, "\n");
	} else if (Array.isArray(value)) {
		for (const item of value) collectStrings(item, out);
	} else if (typeof value === "object" && value !== null) {
		for (const [key, item] of Object.entries(value)) {
			if (!IGNORED_FIELDS.has(key)) collectStrings(item, out);
		}
	}
}

/** Every string value of a message, each followed by a newline, without ids and timestamps. */
function searchableText(message: AgentMessage): string {
	const out: string[] = [];
	collectStrings(message, out);
	return out.join("");
}

/**
 * The lower-cased text and, for each of its UTF-16 code units, the offset in the original text of the code
 * point it came from. Lower-casing can change lengths ("İ" becomes two code units), so matches found in
 * the lower-cased text are mapped back through this table before snippets are cut from the original.
 */
function lowerWithOrigins(text: string): { lower: string; origins: number[] } {
	let lower = "";
	const origins: number[] = [];
	let offset = 0;
	for (const char of text) {
		const lowered = char.toLowerCase();
		lower += lowered;
		for (let unit = 0; unit < lowered.length; unit++) origins.push(offset);
		offset += char.length;
	}
	origins.push(offset);
	return { lower, origins };
}

function lowerCodePoints(text: string): string {
	return Array.from(text, (char) => char.toLowerCase()).join("");
}

/** Moves `offset` off the second half of a surrogate pair, so a cut never splits a character. */
function characterBoundary(text: string, offset: number): number {
	const code = text.charCodeAt(offset);
	return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset;
}

function snippet(text: string, start: number, end: number): string {
	const from = characterBoundary(text, Math.max(0, start - SNIPPET_RADIUS));
	const to = characterBoundary(text, Math.min(text.length, end + SNIPPET_RADIUS));
	return text.slice(from, to).split(/\s+/).filter(Boolean).join(" ");
}

/**
 * Case-insensitive search through the original entries of the folds in force on `branch`, in fold order,
 * returning at most {@link FOLD_SEARCH_LIMIT} non-overlapping matches.
 */
export function searchFolds(branch: readonly SessionEntry[], query: string): FoldHit[] {
	const needle = lowerCodePoints(query.trim());
	if (needle === "") return [];
	const hits: FoldHit[] = [];
	for (const fold of analyzeBranch(branch).folds) {
		for (const entry of branch.slice(fold.start, fold.end + 1)) {
			for (const message of sessionEntryToContextMessages(entry)) {
				const text = searchableText(message);
				const { lower, origins } = lowerWithOrigins(text);
				let found = lower.indexOf(needle);
				while (found !== -1) {
					const start = origins[found] ?? 0;
					const end = origins[found + needle.length] ?? text.length;
					hits.push({ foldId: fold.id, entryId: entry.id, snippet: snippet(text, start, end) });
					if (hits.length >= FOLD_SEARCH_LIMIT) return hits;
					found = lower.indexOf(needle, found + needle.length);
				}
			}
		}
	}
	return hits;
}
