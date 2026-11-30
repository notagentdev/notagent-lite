import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	estimateTokens,
	type SessionProjectionView,
	SystemTokenCounter,
} from "../session/index.ts";
import { ReadHistory } from "./read-history.ts";
import { convertToLlm, isContextMessage, projectSystemMessage, sameNames } from "./request.ts";

/** The reusable portion of a request, indexed by the session projection's append-only view. */
export class RequestProjection {
	private pruneEnabled = false;
	private candidates = new Set<string>();
	readonly pruned = new Map<string, string>();
	private reads?: ReadHistory;
	private readonly dedupe: boolean;
	private source?: SessionProjectionView;
	private hidden: ReadonlySet<string> = new Set();
	private count = 0;
	private readonly systemEntries: { index: number; message: SystemMessage }[] = [];
	readonly messages: Message[] = [];
	readonly conversation: Message[] = [];
	private system = new SystemTokenCounter();
	conversationTokens = 0;
	anchor?: {
		id: string;
		tokens: number;
		conversationThrough: number;
		systemThrough: { collapsed: number; patches: number };
		index: number;
	};

	constructor(dedupe = false) {
		this.dedupe = dedupe;
	}

	tokens(inPlace: boolean): number {
		return this.conversationTokens + (inPlace ? this.system.patches : this.system.collapsed);
	}

	systemThroughAnchor(inPlace: boolean): number {
		return (inPlace ? this.anchor?.systemThrough.patches : this.anchor?.systemThrough.collapsed) ?? 0;
	}

	update(source: SessionProjectionView, hidden: ReadonlySet<string>, prune?: () => Set<string>): this {
		if (source !== this.source || (this.pruneEnabled && !prune)) {
			// A newly exposed recovery tool cannot retroactively prune a warm prefix.
			this.pruneEnabled = Boolean(prune);
			this.candidates = prune?.() ?? new Set();
			this.pruned.clear();
			this.source = source;
			this.reads = this.dedupe ? new ReadHistory() : undefined;
			this.count = 0;
			this.messages.length = 0;
			this.systemEntries.length = 0;
			this.conversation.length = 0;
			this.system = new SystemTokenCounter();
			this.conversationTokens = 0;
			this.anchor = undefined;
		} else if (!sameNames(hidden, this.hidden)) {
			this.reprojectSystems(hidden);
		}
		this.hidden = hidden;
		for (const { sourceEntry, messages } of source.entries.slice(this.count)) {
			for (const message of messages)
				this.append(message, sourceEntry.id, sourceEntry.type === "message" && sourceEntry.message === message);
		}
		this.count = source.entries.length;
		return this;
	}

	private systemSizes() {
		return { collapsed: this.system.collapsed, patches: this.system.patches };
	}

	private reprojectSystems(hidden: ReadonlySet<string>): void {
		this.system = new SystemTokenCounter();
		if (this.anchor) this.anchor.systemThrough = this.systemSizes();
		for (const entry of this.systemEntries) {
			const message = projectSystemMessage(entry.message, hidden);
			this.messages[entry.index] = message;
			this.system.append(message);
			if (this.anchor && entry.index < this.anchor.index) this.anchor.systemThrough = this.systemSizes();
		}
	}

	private append(message: AgentMessage, id: string, unedited: boolean): void {
		if (!isContextMessage(message)) return;
		if (message.role === "system") {
			const projected = projectSystemMessage(message, this.hidden);
			this.systemEntries.push({ index: this.messages.length, message });
			this.messages.push(projected);
			this.system.append(projected);
			return;
		}
		for (const original of convertToLlm([message])) {
			let converted = original;
			if (
				original.role === "toolResult" &&
				!original.isError &&
				unedited &&
				this.candidates.has(id) &&
				["read", "bash", "powershell", "find", "ls", "grep"].includes(original.toolName)
			) {
				const block = original.content[0];
				if (
					original.content.length === 1 &&
					block?.type === "text" &&
					block.text.length >= 8192 &&
					!block.text.includes("<system_reminder>")
				) {
					this.pruned.set(id, block.text);
					converted = {
						...original,
						content: [
							{
								type: "text",
								text: `Earlier ${original.toolName} result (${block.text.length} characters). For exact output call context_fold(action="restore_to_file", fold_id="${id}") and read the returned file.`,
							},
						],
					};
				}
			}
			converted = this.reads?.project(converted) ?? converted;
			const tokens = estimateTokens(converted);
			this.messages.push(converted);
			this.conversation.push(converted);
			this.conversationTokens += tokens;
			if (converted.role === "assistant") {
				const reported = calculateContextTokens(converted.usage);
				if (reported > 0)
					this.anchor = {
						id,
						tokens: reported,
						conversationThrough: this.conversationTokens,
						systemThrough: this.systemSizes(),
						index: this.messages.length - 1,
					};
			}
		}
	}
}
