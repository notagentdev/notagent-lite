import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
	contentText,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/types.ts";

export const timestamp = "2026-01-01T00:00:00.000Z";

export function message(id: string, value: AgentMessage): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp, message: value };
}

export function user(id: string, content: string): SessionMessageEntry {
	return message(id, { role: "user", content, timestamp: 0 });
}

export function assistant(id: string, content: Parameters<typeof fauxAssistantMessage>[0]): SessionMessageEntry {
	return message(id, fauxAssistantMessage(content));
}

export function tool(
	id: string,
	toolCallId: string,
	text: string,
	nestedCalls?: {
		calls: { id: string; name: string; arguments: { path: string }; status: "ok" }[];
		complete: boolean;
	},
	toolName = "read",
): SessionMessageEntry {
	return message(id, {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: 0,
		nestedCalls,
	});
}

export function branch(...entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }));
}

export function provider(contextWindow = 32768) {
	const handle = fauxProvider({
		models: [{ id: "summary", reasoning: true, contextWindow, maxTokens: 4096 }],
	});
	const models = createModels();
	models.setProvider(handle.provider);
	const stream: StreamFn = (model, context, options) => models.streamSimple(model, context, options);
	return { ...handle, model: handle.getModel(), stream };
}

export function promptOf(context: TranscriptContext): string {
	const last = context.messages.at(-1);
	return last?.role === "user" ? contentText(last.content) : "";
}
