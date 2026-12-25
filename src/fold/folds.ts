import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage, ToolCall } from "@earendil-works/pi-ai";
import type { ContextEditEntry, SessionEntry } from "../session/index.ts";
import { estimateTokens, legacyCheckpoint, projectContextEntry, SystemTokenCounter } from "../session/index.ts";
import { foldMessage } from "./message.ts";
import { FOLD_REMINDER_TYPE, type FoldRecord, readFoldRecord, readUnfoldTarget } from "./records.ts";

/** An inclusive range of branch indices. */
export interface IndexRange {
	start: number;
	end: number;
}

/** A fold in force. `start` and `end` are inclusive indices into the analysed branch. */
export interface ActiveFold extends IndexRange {
	/** The id of the fold entry, which is how the model names the fold. */
	id: string;
	record: FoldRecord;
	/** Timestamp of the range's last entry, which the summary message carries. */
	endTimestamp: string;
	/** Estimated tokens of the summary message that stands in for the range. */
	summaryTokens: number;
	/** The folds this one replaced by containing them; an unfold brings them back. */
	covered: readonly ActiveFold[];
}

/**
 * One unit the model can fold: an assistant message and the tool results it produced. Folding whole steps
 * keeps every tool call next to its result, which providers require. `start` and `end` are inclusive branch
 * indices; `id` is the assistant entry's id.
 */
export interface Step extends IndexRange {
	id: string;
	/** The id of the step's last entry: its last tool result, or the assistant entry itself. */
	lastEntryId: string;
	/** A reminder delivered immediately after this step, included only by a default end. */
	trailingReminder?: { index: number; id: string };
	/** Estimated tokens the step contributes to the context, after context edits. */
	tokens: number;
	preview: string;
	/** True when a context edit removed the assistant message from the context. */
	hidden: boolean;
}

/** One accepted fold or unfold, with the folds in force right after it. */
export interface FoldEvent {
	index: number;
	folds: readonly ActiveFold[];
}

/** How much work an analysis has done; the runtime and tests use it to check that work stays incremental. */
export interface FoldAnalysisStats {
	/** Token estimates computed (one per message estimated; cached estimates are not counted). */
	estimates: number;
	/** Full analyses of a branch from its root. */
	rebuilds: number;
	/** Entries processed in total, by rebuilds and by extensions. */
	entriesProcessed: number;
}

const PREVIEW_TEXT_LENGTH = 70;

function messageRole(entry: SessionEntry): string | undefined {
	return entry.type === "message" && typeof entry.message.role === "string" ? entry.message.role : undefined;
}

/**
 * Entries a fold keeps in place inside its range: the user's own messages, and system or tool-state updates,
 * which must never be hidden behind a summary. Everything else in the range is replaced.
 */
export function keptByFold(entry: SessionEntry): boolean {
	const role = messageRole(entry);
	return role === "user" || role === "system";
}

/** Entries after which the analysis must start over: they change the boundary or earlier contributions. */
function restructures(entry: SessionEntry): boolean {
	return entry.type === "compaction" || entry.type === "context_edit";
}

export function contains(outer: IndexRange, inner: IndexRange): boolean {
	return outer.start <= inner.start && inner.end <= outer.end;
}

/** Index of the first element whose `start` is at least `start`, in an array sorted by `start`. */
function lowerBound(sorted: readonly IndexRange[], start: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((sorted[middle]?.start ?? 0) < start) low = middle + 1;
		else high = middle;
	}
	return low;
}

export function normalizeWhitespace(text: string): string {
	return text.split(/\s+/).filter(Boolean).join(" ");
}

function stepPreview(messages: readonly AgentMessage[]): string {
	const tools: string[] = [];
	let text = "";
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") tools.push(block.name);
			if (block.type === "text" && text === "") text = normalizeWhitespace(block.text);
		}
	}
	const clipped = Array.from(text).slice(0, PREVIEW_TEXT_LENGTH).join("");
	return [tools.join(", "), clipped].filter(Boolean).join(" | ");
}

/**
 * Folding's view of one branch (root to leaf): the steps, the folds in force, token totals and the reminder
 * watermark. Fold and unfold records are replayed in order, each accepted only if it would have been legal at
 * its position in history. The runtime appends new entries in O(new entries); only a compaction, a context
 * edit or a move to another branch starts the analysis over. Token estimates are cached per entry.
 */
export class FoldAnalysis {
	readonly stats: FoldAnalysisStats = { estimates: 0, rebuilds: 0, entriesProcessed: 0 };
	private readonly estimateCache = new Map<string, number>();
	private projectSystem: (message: SystemMessage) => SystemMessage = (message) => message;
	private system = new SystemTokenCounter();
	private inPlaceSystem = true;
	private systemEntries: { index: number; message: SystemMessage; patches: number }[] = [];
	private forcedSystemTokens?: number;
	private entries: SessionEntry[] = [];
	private boundary = 0;
	private edits = new Map<string, ContextEditEntry>();
	private positions = new Map<string, number>();
	private rawPrefix: number[] = [0];
	private removablePrefix: number[] = [0];
	private allSteps: Step[] = [];
	private stepAtStart = new Map<number, Step>();
	private stepAtEnd = new Map<number, Step>();
	private newestOpen = false;
	private openSteps: Step[] = [];
	private openIds = new Set<string>();
	private mass = 0;
	private visibleOpen = 0;
	private calls = new Map<string, number>();
	private crossings = new Map<number, string>();
	private inForce: ActiveFold[] = [];
	private foldEvents: FoldEvent[] = [];
	private mark = 0;
	private standing = false;

	setSystemProjection(project: (message: SystemMessage) => SystemMessage): void {
		this.projectSystem = project;
		this.system = new SystemTokenCounter();
		for (const entry of this.systemEntries) {
			this.system.append(project(entry.message));
			entry.patches = this.system.patches;
		}
	}

	setSystemMode(inPlace: boolean, forcedTokens?: number): void {
		this.inPlaceSystem = inPlace;
		this.forcedSystemTokens = forcedTokens;
	}

	private systemTokensThrough(index: number): number {
		const headIndex = Math.max(0, this.boundary - 1);
		// A single head leads the request even when the journal's first declaration is late.
		if (this.forcedSystemTokens !== undefined || !this.inPlaceSystem)
			return index >= headIndex ? (this.forcedSystemTokens ?? this.system.collapsed) : 0;
		const last = this.systemEntries.at(-1);
		if (!last) return 0;
		if (index >= last.index) return last.patches;
		let low = 0;
		let high = this.systemEntries.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if ((this.systemEntries[mid]?.index ?? Infinity) <= index) low = mid + 1;
			else high = mid;
		}
		return this.systemEntries[low - 1]?.patches ?? 0;
	}

	/** Brings the analysis up to date with `branch` and returns it. */
	update(branch: readonly SessionEntry[]): this {
		const known = this.entries.length;
		const lastKnown = this.entries[known - 1];
		const continues = known > 0 && branch.length >= known && branch[known - 1]?.id === lastKnown?.id;
		return continues ? this.append(branch.slice(known)) : this.reset(branch);
	}

	/** Appends a suffix in root-to-leaf order, replaying the branch if the suffix changes earlier entries. */
	append(entries: readonly SessionEntry[]): this {
		if (entries.some(restructures)) {
			this.entries = this.entries.concat(entries);
			return this.rebuild();
		}
		const start = this.entries.length;
		entries.forEach((entry, offset) => {
			this.entries.push(entry);
			this.process(entry, start + offset);
		});
		return this;
	}

	/** Replaces the analysed branch with an owned copy and replays it. */
	reset(branch: readonly SessionEntry[]): this {
		this.entries = branch.slice();
		return this.rebuild();
	}

	/** The analysed branch, root to leaf. */
	get branch(): readonly SessionEntry[] {
		return this.entries;
	}

	/** Index of the first entry after the newest compaction; nothing before it can be folded. */
	get first(): number {
		return this.boundary;
	}

	/** Folds in force, sorted by start. */
	get folds(): readonly ActiveFold[] {
		return this.inForce;
	}

	/** Every step after the newest compaction, including folded ones and the newest. */
	get steps(): readonly Step[] {
		return this.allSteps;
	}

	/** The steps the model may fold, oldest first: finished, not inside a fold, not hidden by a context edit. */
	get foldable(): Step[] {
		return this.openSteps.filter((step) => !step.hidden);
	}

	/** Number of foldable steps. */
	get foldableCount(): number {
		return this.visibleOpen;
	}

	/** Estimated tokens of the foldable steps. */
	get foldableMass(): number {
		return this.mass;
	}

	/** The oldest foldable step. */
	get firstFoldable(): Step | undefined {
		return this.openSteps.find((step) => !step.hidden);
	}

	/** The newest foldable step. */
	get lastFoldable(): Step | undefined {
		return this.openSteps.findLast((step) => !step.hidden);
	}

	/**
	 * The foldable mass at the last accepted reminder event: a standing reminder sets it to the mass foldable
	 * when it was appended, an accepted unfold to the mass foldable right after it, an accepted fold resets it
	 * to zero. Ignored records do not touch it.
	 */
	get watermark(): number {
		return this.mark;
	}

	/** Whether the newest reminder is unanswered: no fold or unfold was accepted after it. */
	get reminderStanding(): boolean {
		return this.standing;
	}

	/** The accepted fold and unfold events, in order. */
	get events(): readonly FoldEvent[] {
		return this.foldEvents;
	}

	/** The branch index of entry `id`, if it is on the branch. */
	indexOf(id: string): number | undefined {
		return this.positions.get(id);
	}

	/** The messages the entry at `index` gives the context, after context edits and before folds. */
	messagesAt(index: number): AgentMessage[] {
		const entry = this.entries[index];
		return entry ? projectContextEntry(entry, this.edits.get(entry.id)) : [];
	}

	/** Estimated tokens that context edits recorded after `index` took out of the entries up to it. */
	editedSince(index: number): number {
		let saved = 0;
		for (let at = index + 1; at < this.entries.length; at++) {
			const edit = this.entries[at];
			const target = edit?.type === "context_edit" ? this.positions.get(edit.targetId) : undefined;
			const entry = target !== undefined && target <= index ? this.entries[target] : undefined;
			if (!entry || this.edits.get(entry.id) !== edit) continue;
			const original = projectContextEntry(entry).reduce((total, message) => total + estimateTokens(message), 0);
			saved += original - this.estimate(entry, projectContextEntry(entry, this.edits.get(entry.id)));
		}
		return saved;
	}

	/** The tool call with id `callId`, unless a context edit removed it. */
	callOf(callId: string): ToolCall | undefined {
		const index = this.calls.get(callId);
		if (index === undefined) return undefined;
		for (const message of this.messagesAt(index)) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) if (block.type === "toolCall" && block.id === callId) return block;
		}
		return undefined;
	}

	/** A step by the id of its assistant entry. */
	step(id: string): Step | undefined {
		const index = this.positions.get(id);
		const step = index === undefined ? undefined : this.stepAtStart.get(index);
		return step?.id === id ? step : undefined;
	}

	/** Whether `step` is foldable now. */
	isFoldable(step: Step): boolean {
		return this.openIds.has(step.id) && !step.hidden;
	}

	/** The fold in force whose entry id is `id`. */
	fold(id: string): ActiveFold | undefined {
		return this.inForce.find((fold) => fold.id === id);
	}

	/** The fold in force that contains `range`, if any. */
	foldContaining(range: IndexRange): ActiveFold | undefined {
		const candidate = this.inForce[lowerBound(this.inForce, range.start + 1) - 1];
		return candidate && contains(candidate, range) ? candidate : undefined;
	}

	/** The fold in force with the greatest end before `index`. */
	foldBefore(index: number): ActiveFold | undefined {
		const candidate = this.inForce[lowerBound(this.inForce, index) - 1];
		return candidate && candidate.end < index ? candidate : undefined;
	}

	/** The id of a tool call whose call and result lie on different sides of the cut before `index`. */
	crossingAt(index: number): string | undefined {
		return this.crossings.get(index);
	}

	/** Estimated tokens of the entries in the inclusive range, after context edits and before folds. */
	rawTokens(start: number, end: number): number {
		return (
			(this.rawPrefix[end + 1] ?? 0) -
			(this.rawPrefix[start] ?? 0) +
			this.systemTokensThrough(end) -
			this.systemTokensThrough(start - 1)
		);
	}

	/** Estimated tokens, in the inclusive range, of entries a fold keeps in place. */
	keptTokens(start: number, end: number): number {
		return this.rawTokens(start, end) - this.removableTokens(start, end);
	}

	private removableTokens(start: number, end: number): number {
		return (this.removablePrefix[end + 1] ?? 0) - (this.removablePrefix[start] ?? 0);
	}

	/**
	 * Estimated tokens that the entries up to index `end` (inclusive) contribute to the context when `folds`
	 * are in force: inside a fold only kept entries count, and a fold's summary counts once its range is
	 * complete. Constant work per fold.
	 */
	contextUpTo(end: number, folds: readonly ActiveFold[] = this.inForce): number {
		let total = this.rawTokens(0, end);
		for (const fold of folds) {
			if (fold.start > end) continue;
			const last = Math.min(fold.end, end);
			total -= this.removableTokens(fold.start, last);
			if (fold.end <= end) total += fold.summaryTokens;
		}
		return total;
	}

	/** Estimated tokens the context holds from index `start` to the end of the branch, with the folds in force. */
	contextFrom(start: number): number {
		const last = this.entries.length - 1;
		return this.contextUpTo(last) - this.contextUpTo(start - 1);
	}

	/** The folds that were in force for a request made just before index `index`. */
	foldsBefore(index: number): readonly ActiveFold[] {
		return this.foldEvents.findLast((event) => event.index < index)?.folds ?? [];
	}

	private rebuild(): this {
		const branch = this.entries;
		this.stats.rebuilds++;
		this.boundary = branch.findLastIndex((entry) => entry.type === "compaction") + 1;
		this.edits = new Map();
		for (const entry of branch.slice(this.boundary)) {
			if (entry.type === "context_edit") this.edits.set(entry.targetId, entry);
		}
		this.positions = new Map();
		this.systemEntries = [];
		this.system = new SystemTokenCounter();
		this.rawPrefix = [0];
		this.removablePrefix = [0];
		this.allSteps = [];
		this.stepAtStart = new Map();
		this.stepAtEnd = new Map();
		this.newestOpen = false;
		this.openSteps = [];
		this.openIds = new Set();
		this.mass = 0;
		this.visibleOpen = 0;
		this.calls = new Map();
		this.crossings = new Map();
		this.inForce = [];
		this.foldEvents = [];
		this.mark = 0;
		this.standing = false;
		for (const [index, entry] of branch.entries()) this.process(entry, index);
		return this;
	}

	private estimate(entry: SessionEntry, messages: readonly AgentMessage[]): number {
		const edit = this.edits.get(entry.id);
		const key = edit ? `${entry.id}\u0000${edit.id}` : entry.id;
		const cached = this.estimateCache.get(key);
		if (cached !== undefined) return cached;
		let total = 0;
		for (const message of messages) {
			this.stats.estimates++;
			total += estimateTokens(message);
		}
		this.estimateCache.set(key, total);
		return total;
	}

	private process(entry: SessionEntry, index: number): void {
		this.stats.entriesProcessed++;
		this.positions.set(entry.id, index);
		const counted = index >= this.boundary;
		const messages = counted ? projectContextEntry(entry, this.edits.get(entry.id)) : [];
		const system = this.systemMessage(entry, index);
		if (system) {
			this.system.append(this.projectSystem(system));
			this.systemEntries.push({ index, message: system, patches: this.system.patches });
			this.stats.estimates++;
		}
		const tokens = counted && !system ? this.estimate(entry, messages) : 0;
		this.rawPrefix.push((this.rawPrefix.at(-1) ?? 0) + tokens);
		this.removablePrefix.push((this.removablePrefix.at(-1) ?? 0) + (keptByFold(entry) ? 0 : tokens));
		if (!counted) return;
		this.trackSteps(entry, index, messages, tokens);
		this.trackExchanges(messages, index);
		const record = readFoldRecord(entry);
		if (record) this.replayFold(entry, index, record);
		const target = readUnfoldTarget(entry);
		if (target !== undefined) this.replayUnfold(index, target);
		if (entry.type === "custom_message" && entry.customType === FOLD_REMINDER_TYPE) {
			this.mark = this.mass;
			this.standing = true;
			const newest = this.allSteps.at(-1);
			if (newest?.end === index - 1) {
				newest.trailingReminder = { index, id: entry.id };
				this.stepAtEnd.set(index, newest);
			}
		}
	}

	private systemMessage(entry: SessionEntry, index: number): SystemMessage | undefined {
		if (index >= this.boundary && entry.type === "message" && entry.message.role === "system") return entry.message;
		if (index === this.boundary - 1 && entry.type === "compaction")
			return entry.systemMessage ?? legacyCheckpoint(this.entries, index);
	}

	private trackSteps(entry: SessionEntry, index: number, messages: readonly AgentMessage[], tokens: number): void {
		const role = messageRole(entry);
		const newest = this.allSteps.at(-1);
		if (role === "assistant") {
			// The step that was newest is finished now; nothing can have folded it yet.
			if (newest) this.open(newest, this.openSteps.length);
			const step: Step = {
				id: entry.id,
				lastEntryId: entry.id,
				start: index,
				end: index,
				tokens,
				preview: stepPreview(messages),
				hidden: messages.length === 0,
			};
			this.allSteps.push(step);
			this.stepAtStart.set(index, step);
			this.stepAtEnd.set(index, step);
			this.newestOpen = true;
		} else if (role === "toolResult") {
			if (newest && this.newestOpen) {
				this.stepAtEnd.delete(newest.end);
				if (newest.trailingReminder) this.stepAtEnd.delete(newest.trailingReminder.index);
				newest.trailingReminder = undefined;
				newest.end = index;
				newest.lastEntryId = entry.id;
				newest.tokens += tokens;
				this.stepAtEnd.set(index, newest);
			}
		} else if (role !== undefined && role !== "system") {
			// Anything else the model reads closes the step: a user message, a shell command the user ran.
			this.newestOpen = false;
		}
	}

	private trackExchanges(messages: readonly AgentMessage[], index: number): void {
		for (const message of messages) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") this.calls.set(block.id, index);
				}
			}
			if (message.role !== "toolResult") continue;
			const call = this.calls.get(message.toolCallId);
			if (call === undefined) continue;
			// Every cut between the call and its result would separate them.
			for (let cut = call + 1; cut <= index; cut++) {
				if (!this.crossings.has(cut)) this.crossings.set(cut, message.toolCallId);
			}
		}
	}

	private open(step: Step, at: number): void {
		this.openSteps.splice(at, 0, step);
		this.openIds.add(step.id);
		if (step.hidden) return;
		this.mass += step.tokens;
		this.visibleOpen++;
	}

	private closeRange(range: IndexRange): void {
		const from = lowerBound(this.openSteps, range.start);
		let to = from;
		while (to < this.openSteps.length && (this.openSteps[to]?.end ?? Number.POSITIVE_INFINITY) <= range.end) to++;
		for (const step of this.openSteps.splice(from, to - from)) {
			this.openIds.delete(step.id);
			if (step.hidden) continue;
			this.mass -= step.tokens;
			this.visibleOpen--;
		}
	}

	/** Whether `index` starts a unit that may begin a fold: an unfolded finished step or a fold in force. */
	private unitStartsAt(index: number): boolean {
		const step = this.stepAtStart.get(index);
		if (step && this.openIds.has(step.id)) return true;
		return this.inForce[lowerBound(this.inForce, index)]?.start === index;
	}

	private unitEndsAt(index: number): boolean {
		const step = this.stepAtEnd.get(index);
		if (step && this.openIds.has(step.id)) return true;
		return this.inForce[lowerBound(this.inForce, index + 1) - 1]?.end === index;
	}

	/**
	 * Applies a saved fold only if it would have been legal when it was recorded: a non-blank summary, a range
	 * of whole finished steps and folds before the record (so never the step that was newest then), and no
	 * tool call cut off from its result. Anything else in a hand-edited file is ignored.
	 */
	private replayFold(entry: SessionEntry, index: number, record: FoldRecord): void {
		const start = this.positions.get(record.firstEntryId);
		const end = this.positions.get(record.lastEntryId);
		if (record.summary.trim() === "" || start === undefined || end === undefined) return;
		if (start < this.boundary || start > end || end >= index) return;
		if (!this.unitStartsAt(start) || !this.unitEndsAt(end)) return;
		if (this.crossings.has(start) || this.crossings.has(end + 1)) return;
		const endEntry = this.entries[end];
		if (endEntry === undefined) return;
		const from = lowerBound(this.inForce, start);
		let to = from;
		while (to < this.inForce.length && (this.inForce[to]?.end ?? Number.POSITIVE_INFINITY) <= end) to++;
		const covered = this.inForce.slice(from, to);
		const fold: ActiveFold = {
			id: entry.id,
			record,
			start,
			end,
			endTimestamp: endEntry.timestamp,
			summaryTokens: this.summaryTokens(entry.id, record, endEntry.timestamp),
			covered,
		};
		this.closeRange(fold);
		this.inForce.splice(from, to - from, fold);
		this.mark = 0;
		this.standing = false;
		this.foldEvents.push({ index, folds: this.inForce.slice() });
	}

	private replayUnfold(index: number, foldId: string): void {
		const position = this.inForce.findIndex((fold) => fold.id === foldId);
		const fold = this.inForce[position];
		if (fold === undefined) return;
		this.inForce.splice(position, 1, ...fold.covered);
		const restored = this.allSteps.slice(
			lowerBound(this.allSteps, fold.start),
			lowerBound(this.allSteps, fold.end + 1),
		);
		let at = lowerBound(this.openSteps, fold.start);
		for (const step of restored) {
			if (fold.covered.some((inner) => contains(inner, step))) continue;
			this.open(step, at);
			at++;
		}
		this.mark = this.mass;
		this.standing = false;
		this.foldEvents.push({ index, folds: this.inForce.slice() });
	}

	private summaryTokens(foldId: string, record: FoldRecord, endTimestamp: string): number {
		const key = `fold\u0000${foldId}`;
		const cached = this.estimateCache.get(key);
		if (cached !== undefined) return cached;
		this.stats.estimates++;
		const tokens = estimateTokens(foldMessage(foldId, record, endTimestamp));
		this.estimateCache.set(key, tokens);
		return tokens;
	}
}

/** A fresh analysis of `branch`, for one-off callers. */
export function analyzeFolds(branch: readonly SessionEntry[]): FoldAnalysis {
	return new FoldAnalysis().update(branch);
}

/** Either a branch (root to leaf) or an analysis of one; every query accepts both. */
export type FoldInput = readonly SessionEntry[] | FoldAnalysis;

export function toAnalysis(input: FoldInput): FoldAnalysis {
	return input instanceof FoldAnalysis ? input : analyzeFolds(input);
}

/** The folds in force, sorted by where they start. */
export function activeFolds(input: FoldInput): readonly ActiveFold[] {
	return toAnalysis(input).folds;
}

/** The steps the model may fold, oldest first. */
export function foldableSteps(input: FoldInput): Step[] {
	return toAnalysis(input).foldable;
}
