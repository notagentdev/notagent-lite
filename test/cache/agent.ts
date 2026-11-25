import type { SessionManager } from "../../src/session/index.ts";
import type { JsonObject, ScriptedReply, SimulatedRequest } from "./anthropic-simulator.ts";

/** Lines per investigated file; each file is about 10,000 characters, about 2,500 estimated tokens. */
const LINES_PER_FILE = 220;

export function fileName(index: number): string {
	return `module-${String(index).padStart(2, "0")}.txt`;
}

/** Deterministic, distinct file contents: large tool results without any repetition between files. */
export function investigationFiles(count: number): Record<string, string> {
	const files: Record<string, string> = {};
	for (let file = 0; file < count; file++) {
		const lines = Array.from(Array(LINES_PER_FILE).keys(), (line) => {
			const value = ((file + 1) * 7919 * (line + 1) * 104_729) % 1_000_003;
			return `module ${file} record ${String(line).padStart(4, "0")}: value=${String(value).padStart(7, "0")} ok`;
		});
		files[fileName(file)] = `${lines.join("\n")}\n`;
	}
	return files;
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blocksOf(message: JsonObject): JsonObject[] {
	const content = message.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.filter(isObject) : [];
}

function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value
		.filter(isObject)
		.map((block) => (typeof block.text === "string" ? block.text : ""))
		.join("");
}

const REMINDER = /\[Context reminder:[^\]]*from "([^"]+)" through "([^"]+)"/;

/** What the scripted model sees in a request: the trailing user messages after its last answer. */
export interface Turn {
	index: number;
	/** The reminder delivered with this request, if any. */
	reminder?: { from: string; to: string };
	/** The result of the model's last tool call, if this request carries one. */
	result?: { text: string; isError: boolean };
	/** A user prompt in this request, if any. */
	prompt?: string;
	/** Whether the request declares the context_fold tool. */
	foldTool: boolean;
}

export function turnOf({ index, body }: SimulatedRequest): Turn {
	const messages = Array.isArray(body.messages) ? body.messages.filter(isObject) : [];
	const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");
	const trailing = messages.slice(lastAnswer + 1).flatMap(blocksOf);
	const answer = messages[lastAnswer];
	const foldCall =
		answer && blocksOf(answer).find((block) => block.type === "tool_use" && block.name === "context_fold");
	const turn: Turn = {
		index,
		foldTool: Array.isArray(body.tools) && body.tools.some((tool) => isObject(tool) && tool.name === "context_fold"),
	};
	for (const block of trailing) {
		if (block.type === "tool_result" && (!foldCall || block.tool_use_id === foldCall.id)) {
			turn.result = { text: textOf(block.content), isError: block.is_error === true };
		}
		if (block.type !== "text" || typeof block.text !== "string") continue;
		const reminder = REMINDER.exec(block.text);
		if (reminder?.[1] && reminder[2]) turn.reminder = { from: reminder[1], to: reminder[2] };
		else if (!block.text.startsWith("[")) turn.prompt = block.text;
	}
	return turn;
}

/** The parts of a context_fold status result the scripted model acts on. */
export interface Status {
	steps: { id: string; tokens: number }[];
	nextStart: string;
	extendFold?: string;
}

export function parseStatus(text: string): Status {
	const lines = text.split("\n");
	const header = lines.findIndex((line) => line.startsWith("Foldable steps"));
	const next = lines.findIndex((line) => line.startsWith("The next fold starts at "));
	const steps = lines.slice(header + 1, next).flatMap((line) => {
		const match = /^- (\S+) ~(\d+) tokens/.exec(line);
		return match?.[1] && match[2] ? [{ id: match[1], tokens: Number(match[2]) }] : [];
	});
	const start = /^The next fold starts at ([^,.]+)(?:, or at fold ([^ ]+) to extend it)?\./.exec(lines[next] ?? "");
	if (header < 0 || !start?.[1]) throw new Error(`unexpected status result:\n${text}`);
	return { steps, nextStart: start[1], extendFold: start[2] };
}

/** The number a fold tool message reports as re-sent without the prompt cache. */
export function reportedRewrite(text: string): number {
	const match =
		/about (\d+) tokens after it, plus the new summary, are re-sent/.exec(text) ??
		/about (\d+) tokens are re-sent without the prompt cache/.exec(text) ??
		/leaves about (\d+) tokens after/.exec(text);
	if (!match?.[1]) throw new Error(`no re-sent token count in: ${text}`);
	return Number(match[1]);
}

export function foldedId(text: string): string {
	const match = /into fold (\S+)\. /.exec(text);
	if (!match?.[1]) throw new Error(`not a fold result: ${text}`);
	return match[1];
}

export function readCall(index: number): ScriptedReply {
	return { text: `Next: ${fileName(index)}.`, toolCalls: [{ name: "read", input: { path: fileName(index) } }] };
}

export function statusCall(): ScriptedReply {
	return { toolCalls: [{ name: "context_fold", input: { action: "status" } }] };
}

/** A summary as the tool asks for one: paths, exact values, decisions, what is open. */
export function summaryOf(from: string, to: string): string {
	return [
		`Steps ${from}..${to}: read the module files in order with the read tool, each one complete.`,
		"Every file holds 220 records of the form `module N record NNNN: value=NNNNNNN ok`; all records report ok.",
		"No file needs a change. Values are unique per record; none repeat across modules.",
		"Open: read the remaining modules and report the totals.",
	].join("\n");
}

export function foldCall(from: string, to: string): ScriptedReply {
	return {
		toolCalls: [{ name: "context_fold", input: { action: "fold", from, to, summary: summaryOf(from, to) } }],
	};
}

export function unfoldCall(foldId: string): ScriptedReply {
	return { toolCalls: [{ name: "context_fold", input: { action: "unfold", fold_id: foldId } }] };
}

/** Scenario-specific behaviour; undefined falls back to reading the next file or finishing. */
export type Policy = (turn: Turn, state: AgentState, session: SessionManager) => ScriptedReply | undefined;

/** One context_fold call: the request that made it, its input, and the result the next request carried. */
export interface FoldCall {
	request: number;
	input: Record<string, unknown>;
	result?: { text: string; isError: boolean };
}

export interface AgentState {
	reads: number;
	/** The request that made the model's last call, and that call's name. */
	lastCall?: { request: number; name: string; action?: string };
	foldCalls: FoldCall[];
	/** Per read, in order: the request that issued it. */
	readRequests: number[];
}

export interface InvestigatorOptions {
	files: number;
	/** End the turn after this many reads, once each. */
	turnEnds?: readonly number[];
	policy?: Policy;
}

/**
 * The scripted model: reads the files one per step, ends its turn where told, and lets the scenario policy
 * take over whenever it wants to (fold on a reminder, call status, unfold, ...).
 */
export function investigator(options: InvestigatorOptions) {
	const state: AgentState = { reads: 0, foldCalls: [], readRequests: [] };
	const ended = new Set<number>();
	const script = (request: SimulatedRequest, session: SessionManager): ScriptedReply => {
		const turn = turnOf(request);
		const pending = state.foldCalls.at(-1);
		if (state.lastCall?.name === "context_fold" && pending && turn.result) pending.result = turn.result;
		const reply = options.policy?.(turn, state, session) ?? defaultReply();
		const read = reply.toolCalls?.find((call) => call.name === "read");
		const fold = reply.toolCalls?.find((call) => call.name === "context_fold");
		const call = fold ?? read;
		if (read) {
			state.reads++;
			state.readRequests.push(request.index);
		}
		if (fold) state.foldCalls.push({ request: request.index, input: fold.input });
		state.lastCall = call && {
			request: request.index,
			name: call.name,
			action: typeof call.input.action === "string" ? call.input.action : undefined,
		};
		return reply;
	};
	const defaultReply = (): ScriptedReply => {
		if (options.turnEnds?.includes(state.reads) && !ended.has(state.reads)) {
			ended.add(state.reads);
			return { text: `Read ${state.reads} files so far; pausing here.` };
		}
		if (state.reads < options.files) return readCall(state.reads);
		return { text: `All ${options.files} files read; every record is ok.` };
	};
	return { script, state };
}
