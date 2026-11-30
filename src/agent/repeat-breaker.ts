import type { AgentToolCall } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

export const HANDOFF_REFUSAL =
	"This tool call was not executed: the same tool call was issued 12 times in a row, and this response accepts text only. Reply in text: the current blocker, what you tried, and what you need next.";
const reflect =
	"The same tool call has been repeated several times in a row. Before making your next call, write one sentence stating what new information you expect it to produce. Then act on that sentence: if it names something this result does not already give you, choose the action that best provides it; otherwise, continue with the evidence you already have.";
const conclude =
	"Write your final response now, without any further tool calls. Cover: the current blocker, each approach you have tried and what it established, and the specific information or decision you need from the user to unblock progress. Text only.";
function choose(count: number) {
	return `The same tool call has now been issued ${count} times in a row. Choose exactly one of the following and state your choice before acting:\n(1) Falsification check: run the cheapest test that could conclusively disprove your current approach, if such a test exists.\n(2) Missing input: tell the user precisely what information or decision you need to proceed, and ask for it.\n(3) Conclude: deliver your best result based on the evidence already gathered, listing anything that remains uncertain.`;
}
function sortedKeys(key: string, value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export class RepeatBreaker {
	private previous?: string;
	private count = 0;
	private handoff: "pending" | "reply" | undefined;
	get needsTextReply() {
		return this.handoff === "reply";
	}
	reset() {
		this.previous = undefined;
		this.count = 0;
		this.handoff = undefined;
	}
	takeHandoff(hasCalls: boolean) {
		if (!this.handoff) return false;
		if (!hasCalls) {
			this.reset();
			return false;
		}
		this.handoff = "reply";
		return true;
	}
	observe(calls: readonly AgentToolCall[]) {
		const reminders = new Map<string, string>();
		let last: string | undefined;
		for (const call of calls) {
			const key = JSON.stringify([call.name, call.arguments], sortedKeys);
			if (key === last) continue;
			last = key;
			this.count = this.previous === key ? this.count + 1 : 1;
			this.previous = key;
			if (this.count >= 12) this.handoff = "pending";
			if (this.count >= 3)
				reminders.set(call.id, this.count >= 8 ? conclude : this.count >= 5 ? choose(this.count) : reflect);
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
