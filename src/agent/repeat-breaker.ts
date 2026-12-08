import type { AgentToolCall } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** The longest sequence of calls that is recognized as a loop, such as `[read, edit, test]` repeated. */
const MAX_CYCLE = 8;
/** Repetitions that trigger the first reminder, the choice, the request to conclude, and the text-only handoff. */
const REFLECT = 3;
const CHOOSE = 5;
const CONCLUDE = 8;
const HANDOFF = 12;
/** Enough history to count HANDOFF repetitions of the longest cycle. */
const HISTORY = MAX_CYCLE * HANDOFF;

/** What repeats: one call, or a sequence of `length` calls. */
function subject(length: number) {
	return length === 1 ? "the same tool call" : `the same sequence of ${length} tool calls`;
}
function capitalized(text: string) {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
function refusal(length: number) {
	const issued = length === 1 ? "was issued" : "ran";
	return `This tool call was not executed: ${subject(length)} ${issued} ${HANDOFF} times in a row, and this response accepts text only. Reply in text: the current blocker, what you tried, and what you need next.`;
}
function reflect(length: number) {
	return `${capitalized(subject(length))} has been repeated several times in a row. Before making your next call, write one sentence stating what new information you expect it to produce. Then act on that sentence: if it names something this result does not already give you, choose the action that best provides it; otherwise, continue with the evidence you already have.`;
}
const conclude =
	"Write your final response now, without any further tool calls. Cover: the current blocker, each approach you have tried and what it established, and the specific information or decision you need from the user to unblock progress. Text only.";
function choose(length: number, count: number) {
	const issued = length === 1 ? "has now been issued" : "has now run";
	return `${capitalized(subject(length))} ${issued} ${count} times in a row. Choose exactly one of the following and state your choice before acting:\n(1) Falsification check: run the cheapest test that could conclusively disprove your current approach, if such a test exists.\n(2) Missing input: tell the user precisely what information or decision you need to proceed, and ask for it.\n(3) Conclude: deliver your best result based on the evidence already gathered, listing anything that remains uncertain.`;
}
function sortedKeys(key: string, value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The shortest cycle that ends the history, with how often it repeats back to back. `[a, b, a, b, a, b]` is a
 * cycle of 2 repeated 3 times; `[x, a, a, a]` is a cycle of 1 repeated 3 times.
 */
export function trailingCycle(history: readonly string[]): { length: number; repetitions: number } {
	for (let length = 1; length <= MAX_CYCLE && length * REFLECT <= history.length; length++) {
		const end = history.length;
		let repetitions = 1;
		while ((repetitions + 1) * length <= end) {
			const start = end - (repetitions + 1) * length;
			let same = true;
			for (let index = 0; index < length && same; index++)
				same = history[start + index] === history[end - length + index];
			if (!same) break;
			repetitions++;
		}
		if (repetitions >= REFLECT) return { length, repetitions };
	}
	return { length: 1, repetitions: 1 };
}

export class RepeatBreaker {
	private history: string[] = [];
	/** The cycle and repetition count of the last reminder, so a longer cycle is reminded once per repetition. */
	private reminded?: string;
	private handoff: { state: "pending" | "reply"; refusal: string } | undefined;
	get needsTextReply() {
		return this.handoff?.state === "reply";
	}
	reset() {
		this.history = [];
		this.reminded = undefined;
		this.handoff = undefined;
	}
	/** The refusal for every call of this batch when the loop reached the handoff, otherwise undefined. */
	takeHandoff(hasCalls: boolean): string | undefined {
		if (!this.handoff) return undefined;
		if (!hasCalls) {
			this.reset();
			return undefined;
		}
		this.handoff.state = "reply";
		return this.handoff.refusal;
	}
	observe(calls: readonly AgentToolCall[]) {
		const reminders = new Map<string, string>();
		let last: string | undefined;
		for (const call of calls) {
			const key = JSON.stringify([call.name, call.arguments], sortedKeys);
			if (key === last) continue;
			last = key;
			this.history.push(key);
			if (this.history.length > HISTORY) this.history.splice(0, this.history.length - HISTORY);
			const { length, repetitions } = trailingCycle(this.history);
			if (repetitions < REFLECT) {
				this.reminded = undefined;
				continue;
			}
			const mark = `${length}:${repetitions}`;
			if (mark === this.reminded) continue;
			this.reminded = mark;
			if (repetitions >= HANDOFF) this.handoff = { state: "pending", refusal: refusal(length) };
			reminders.set(
				call.id,
				repetitions >= CONCLUDE ? conclude : repetitions >= CHOOSE ? choose(length, repetitions) : reflect(length),
			);
		}
		return reminders;
	}
}
export function withReminder(result: ToolResultMessage, body: string): ToolResultMessage {
	const content = result.content.slice();
	const last = content.at(-1);
	const reminder = `<system_reminder>\n${body}\n</system_reminder>`;
	if (last?.type === "text")
		content[content.length - 1] = {
			...last,
			text: `${last.text + (last.text && !last.text.endsWith("\n") ? "\n" : "")}\n${reminder}`,
		};
	else content.push({ type: "text", text: reminder });
	return { ...result, content };
}
