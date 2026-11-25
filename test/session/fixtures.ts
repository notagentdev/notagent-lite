import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionHeader, SessionMessageEntry } from "../../src/session/index.ts";

export const timestamp = "2026-01-01T00:00:00.000Z";
export const epoch = Date.parse(timestamp);
export const usage: Usage = {
	input: 8,
	output: 2,
	cacheRead: 32,
	cacheWrite: 16,
	totalTokens: 58,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function header(cwd = process.cwd()): SessionHeader {
	return { type: "session", version: 3, id: "pi-session", timestamp, cwd };
}

export function user(content: string, time = epoch): UserMessage {
	return { role: "user", content, timestamp: time };
}

export function assistant(content: AssistantMessage["content"] = [{ type: "text", text: "answer" }]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		usage,
		timestamp: epoch,
	};
}

export function call(...ids: string[]): AssistantMessage {
	return assistant(ids.map((id) => ({ type: "toolCall", name: "read", id, arguments: { path: "a.txt" } })));
}

export function result(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: "contents" }],
		isError: false,
		timestamp: epoch,
	};
}

export function message(
	id: string,
	parentId: string | null,
	value: SessionMessageEntry["message"],
): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp, message: value };
}

export function requireFile(manager: { getSessionFile(): string | undefined }): string {
	const path = manager.getSessionFile();
	if (!path) throw new Error("Test expected a session path");
	return path;
}

export function jsonl(...records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}
