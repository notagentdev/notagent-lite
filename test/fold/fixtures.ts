import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	FOLD_ENTRY_TYPE,
	FOLD_REMINDER_TYPE,
	type FoldRecord,
	foldReplacements,
	UNFOLD_ENTRY_TYPE,
} from "../../src/fold/index.ts";
import { buildSessionProjection, estimateTokens } from "../../src/session/index.ts";
import type { SessionEntry } from "../../src/session/types.ts";

/** An in-memory session tree with readable ids, built in append order. */
export interface Log {
	entries: SessionEntry[];
	leaf: string | null;
}

export function createLog(): Log {
	return { entries: [], leaf: null };
}

function timestamp(log: Log): string {
	return new Date(Date.UTC(2026, 0, 1) + log.entries.length * 1000).toISOString();
}

function base(log: Log, id: string): { id: string; parentId: string | null; timestamp: string } {
	return { id, parentId: log.leaf, timestamp: timestamp(log) };
}

function push(log: Log, entry: SessionEntry): string {
	log.entries.push(entry);
	log.leaf = entry.id;
	return entry.id;
}

export function addMessage(log: Log, id: string, message: AgentMessage): string {
	return push(log, { ...base(log, id), type: "message", message });
}

export function addCustom(log: Log, id: string, customType: string, data: unknown): string {
	return push(log, { ...base(log, id), type: "custom", customType, data });
}

export function addFold(log: Log, id: string, record: FoldRecord): string {
	return addCustom(log, id, FOLD_ENTRY_TYPE, record);
}

export function addUnfold(log: Log, id: string, foldId: string): string {
	return addCustom(log, id, UNFOLD_ENTRY_TYPE, { foldId });
}

export function addReminder(log: Log, id: string, text: string): string {
	return push(log, {
		...base(log, id),
		type: "custom_message",
		customType: FOLD_REMINDER_TYPE,
		content: text,
		display: false,
	});
}

export function addCompaction(log: Log, id: string, firstKeptEntryId: string, summary: string): string {
	return push(log, { ...base(log, id), type: "compaction", summary, firstKeptEntryId, tokensBefore: 1000 });
}

export function addContextEdit(log: Log, id: string, targetId: string, replacement: string | null): string {
	return push(log, {
		...base(log, id),
		type: "context_edit",
		targetId,
		replacement: replacement === null ? null : { content: replacement },
	});
}

export function moveLeaf(log: Log, id: string | null): void {
	log.leaf = id;
}

/** The entries from the root to the leaf. */
export function branchOf(log: Log): SessionEntry[] {
	const byId = new Map(log.entries.map((entry) => [entry.id, entry]));
	const path: SessionEntry[] = [];
	let entry = log.leaf === null ? undefined : byId.get(log.leaf);
	while (entry) {
		path.push(entry);
		entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
	}
	return path.reverse();
}

const ZERO_USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const TEST_MODEL_ID = "fold-test-model";

export function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

export interface CallSpec {
	id: string;
	name?: string;
	arguments?: Record<string, string>;
}

/** An assistant turn with a signed thinking block, a text block and the given tool calls. */
export function assistant(text: string, calls: CallSpec[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `thinking about ${text}`, thinkingSignature: `sig-${text}` },
			{ type: "text", text },
			...calls.map(
				(call): ToolCall => ({
					type: "toolCall",
					id: call.id,
					name: call.name ?? "grep",
					arguments: call.arguments ?? { pattern: call.id.replace(/^call-/, "term-") },
				}),
			),
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: TEST_MODEL_ID,
		usage: ZERO_USAGE,
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp: 2,
	};
}

export function toolResult(callId: string, text: string, toolName = "grep"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

/** Appends one step: an assistant entry `id` calling one tool, and its result `r<id>`. */
export function addStep(log: Log, id: string, resultText: string): string {
	addMessage(log, id, assistant(`step ${id}`, [{ id: `call-${id}` }]));
	addMessage(log, `r-${id}`, toolResult(`call-${id}`, resultText));
	return id;
}

/** Estimated tokens of the message entries among `entries`. */
export function messageTokens(entries: readonly SessionEntry[]): number {
	return entries.reduce(
		(total, entry) => (entry.type === "message" ? total + estimateTokens(entry.message) : total),
		0,
	);
}

/** The model's context: the session projection with the folds in force applied. */
export function project(log: Log): AgentMessage[] {
	return buildSessionProjection(log.entries, log.leaf, undefined, foldReplacements(branchOf(log))).messages;
}

/**
 * Conversion of agent messages to provider messages with pi's semantics for the roles these tests use
 * (custom and summary messages become user text). notagent-lite's own conversion is applied identically to
 * every build, so the invariants proved on top of this one hold for it too.
 */
export function toLlm(messages: readonly AgentMessage[]): Message[] {
	return messages.map((message): Message => {
		switch (message.role) {
			case "custom":
				return {
					role: "user",
					content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
					timestamp: message.timestamp,
				};
			case "compactionSummary":
			case "branchSummary":
				return { role: "user", content: [{ type: "text", text: message.summary }], timestamp: message.timestamp };
			case "bashExecution":
				return { role: "user", content: [{ type: "text", text: message.command }], timestamp: message.timestamp };
			default:
				return message;
		}
	});
}
