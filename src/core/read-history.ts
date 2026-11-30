import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { CACHEABLE_TEXT_LENGTH } from "../prompt-cache/index.ts";

/** Scoped to one projected branch; the journal retains the full result of every read. */
export class ReadHistory {
	private readonly ranges = new Map<string, string>();
	private readonly calls = new Map<string, string>();
	project(message: Message): Message {
		if (message.role === "assistant") {
			for (const call of message.content) {
				if (call.type !== "toolCall" || call.name !== "read") continue;
				const { path, offset, limit } = call.arguments;
				if (typeof path === "string") this.calls.set(call.id, JSON.stringify({ path, offset: offset ?? 1, limit }));
			}
			return message;
		}
		if (message.role !== "toolResult" || message.toolName !== "read") return message;
		const range = this.calls.get(message.toolCallId);
		this.calls.delete(message.toolCallId);
		const block = message.content[0];
		if (
			!range ||
			message.isError ||
			message.content.length !== 1 ||
			block?.type !== "text" ||
			block.text.includes("<system_reminder>") ||
			block.text.startsWith("Read image file [")
		)
			return message;
		// The unchanged source stays before the pointer even after a projection rebuild.
		if (block.text.length < CACHEABLE_TEXT_LENGTH) {
			this.ranges.delete(range);
			return message;
		}
		const digest = createHash("sha256").update(block.text, "utf16le").digest("hex");
		const prior = this.ranges.get(range);
		if (prior === digest) {
			const note = `Unchanged file range. See earlier read ${range} for the full result.`;
			return note.length < block.text.length ? { ...message, content: [{ type: "text", text: note }] } : message;
		}
		this.ranges.set(range, digest);
		return message;
	}
}
