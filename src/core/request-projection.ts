import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, SystemMessage } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateTokens, type SessionProjectionView } from "../session/index.ts";
import { convertToLlm, isContextMessage, projectSystemMessage } from "./request.ts";

/** The reusable portion of a request, indexed by the session projection's append-only view. */
export class RequestProjection {
	private source?: SessionProjectionView;
	private hidden: ReadonlySet<string> = new Set();
	private count = 0;
	private readonly systemEntries: { index: number; message: SystemMessage; tokens: number }[] = [];
	readonly messages: Message[] = [];
	readonly conversation: Message[] = [];
	tokens = 0;
	conversationTokens = 0;
	anchor?: { message: AssistantMessage; id: string; tokens: number; through: number; index: number };

	update(source: SessionProjectionView, hidden: ReadonlySet<string>): this {
		if (source !== this.source) {
			this.source = source;
			this.count = 0;
			this.messages.length = 0;
			this.systemEntries.length = 0;
			this.conversation.length = 0;
			this.tokens = 0;
			this.conversationTokens = 0;
			this.anchor = undefined;
		} else if (
			hidden !== this.hidden &&
			(hidden.size !== this.hidden.size || [...hidden].some((name) => !this.hidden.has(name)))
		) {
			this.reprojectSystems(hidden);
		}
		this.hidden = hidden;
		for (const { sourceEntry, messages } of source.entries.slice(this.count)) {
			for (const message of messages) this.append(message, sourceEntry.id);
		}
		this.count = source.entries.length;
		return this;
	}

	private reprojectSystems(hidden: ReadonlySet<string>): void {
		for (const entry of this.systemEntries) {
			const message = projectSystemMessage(entry.message, hidden);
			const tokens = estimateTokens(message);
			const delta = tokens - entry.tokens;
			entry.tokens = tokens;
			this.messages[entry.index] = message;
			this.tokens += delta;
			if (this.anchor && entry.index < this.anchor.index) this.anchor.through += delta;
		}
	}

	private append(message: AgentMessage, id: string): void {
		if (!isContextMessage(message)) return;
		if (message.role === "system") {
			const projected = projectSystemMessage(message, this.hidden);
			const tokens = estimateTokens(projected);
			this.systemEntries.push({ index: this.messages.length, message, tokens });
			this.messages.push(projected);
			this.tokens += tokens;
			return;
		}
		for (const converted of convertToLlm([message])) {
			const tokens = estimateTokens(converted);
			this.messages.push(converted);
			this.tokens += tokens;
			this.conversation.push(converted);
			this.conversationTokens += tokens;
			if (converted.role === "assistant") {
				const reported = calculateContextTokens(converted.usage);
				if (reported > 0)
					this.anchor = {
						message: converted,
						id,
						tokens: reported,
						through: this.tokens,
						index: this.messages.length - 1,
					};
			}
		}
	}
}
