import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import { toJsonEvent } from "../json.ts";
import type { RpcEvent, RpcExtensionError } from "./protocol.ts";

export function contentText(content: string | readonly { type: string; text?: string }[]): string {
	return typeof content === "string"
		? content
		: content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

export function lastAssistantText(messages: AgentMessage[]): string | null {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const text = contentText(message.content).trim();
		if (text || message.stopReason === "stop") return text || null;
	}
	return null;
}

export function forkMessages(runtime: SessionRuntime) {
	return runtime.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const text = contentText(entry.message.content);
		return text ? [{ entryId: entry.id, text }] : [];
	});
}

export function wireEvent(event: RuntimeEvent): RpcEvent | RpcExtensionError | undefined {
	if ("diagnostic" in event) return undefined;
	switch (event.type) {
		case "observer_error":
		case "session_recovered":
		case "queue_changed":
			return undefined;
		case "extension_error": {
			const { extensionPath, event: name, error } = event.error;
			return { type: "extension_error", extensionPath, event: name, error };
		}
		case "message_end":
			return { type: event.type, message: event.message };
		default:
			return toJsonEvent(event);
	}
}
