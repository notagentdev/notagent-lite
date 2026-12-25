import { estimateTokens } from "../session/index.ts";
import type { FoldAnalysis } from "./folds.ts";

/** Characters from which a tool result is packed. */
const MIN_PACKED_LENGTH = 8192;
/** Characters kept of the start and of the end, cut at line ends where possible. */
const EXCERPT_LENGTH = 500;
/** Requests that carry a result in full before it may be packed. */
const FULL_REQUESTS = 2;
/**
 * How many times the re-sent tokens a packing must save. At Anthropic's prices the rewrite is paid back after
 * six requests. A higher factor packs later in larger groups, which cost more in the simulator.
 */
const MIN_SAVING = 2;
const MARK = "[Packed ";

/** The replacement of one tool result's content in the context. The session keeps the original. */
export interface PackedOutput {
	entryId: string;
	text: string;
}

function head(text: string): string {
	const part = text.slice(0, EXCERPT_LENGTH);
	const end = part.lastIndexOf("\n");
	return end > 0 ? part.slice(0, end) : part;
}

function tail(text: string): string {
	const part = text.slice(-EXCERPT_LENGTH);
	const start = part.indexOf("\n");
	return start >= 0 && start < part.length - 1 ? part.slice(start + 1) : part;
}

function packedText(entryId: string, toolName: string, text: string): string {
	const note = `${MARK}${toolName} result: ${text.length} characters, start and end below. context_fold with action "read" and entry_id "${entryId}" returns all of it.]`;
	return [note, head(text), "[...]", tail(text)].join("\n");
}

export function isPackedText(text: string): boolean {
	return text.startsWith(MARK);
}

/** Whether the entry's content in the context is a packed form, so its original can be read by id. */
export function isPacked(analysis: FoldAnalysis, index: number): boolean {
	const [message] = analysis.messagesAt(index);
	const block = message?.role === "toolResult" ? message.content[0] : undefined;
	return block?.type === "text" && isPackedText(block.text);
}

/**
 * The large tool results to pack before the next request: each was sent in full twice, and only its start and
 * end stay. Replacing them re-sends what follows the first one without the prompt cache, so they wait until
 * together they save twice as much. The newest step does not count, because no cache holds it yet.
 */
export function outputsToPack(analysis: FoldAnalysis): PackedOutput[] {
	const { steps } = analysis;
	const newest = steps.at(-1);
	const limit = steps.at(-FULL_REQUESTS);
	if (!newest || !limit) return [];
	const candidates: { index: number; saved: number; output: PackedOutput }[] = [];
	for (const step of steps) {
		if (step.start >= limit.start) break;
		if (step.hidden || analysis.foldContaining(step)) continue;
		for (let index = step.start + 1; index <= step.end; index++) {
			const entry = analysis.branch[index];
			const [message] = analysis.messagesAt(index);
			if (!entry || message?.role !== "toolResult") continue;
			const texts = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
			const text = texts.join("\n");
			// Content that is not text cannot be excerpted, and a reminder must keep its words.
			if (texts.length !== message.content.length || text.length < MIN_PACKED_LENGTH) continue;
			if (text.includes("<system_reminder>")) continue;
			const packed = packedText(entry.id, message.toolName, text);
			const saved = estimateTokens(message) - estimateTokens({ ...message, content: [{ type: "text", text: packed }] });
			candidates.push({ index, saved, output: { entryId: entry.id, text: packed } });
		}
	}
	const uncached = analysis.contextFrom(newest.start);
	let saved = candidates.reduce((total, candidate) => total + candidate.saved, 0);
	for (const [position, { index, saved: own }] of candidates.entries()) {
		const rewritten = analysis.contextFrom(index) - uncached - saved;
		if (saved >= MIN_SAVING * rewritten) return candidates.slice(position).map(({ output }) => output);
		saved -= own;
	}
	return [];
}
