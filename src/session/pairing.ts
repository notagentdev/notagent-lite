import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import { PendingToolCallsError, SessionProjectionError } from "./errors.ts";
import type { PendingToolCall } from "./types.ts";

interface CallSlot {
	toolCall: ToolCall;
	matched: boolean;
}

interface CallQueue {
	slots: CallSlot[];
	next: number;
}

export class ToolExchange {
	readonly assistantEntryId: string;
	readonly slots: CallSlot[] = [];
	readonly byId = new Map<string, CallQueue>();
	remaining = 0;

	constructor(assistantEntryId: string, message: Extract<AgentMessage, { role: "assistant" }>) {
		this.assistantEntryId = assistantEntryId;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const slot = { toolCall: block, matched: false };
			this.slots.push(slot);
			const queue = this.byId.get(block.id);
			if (queue) queue.slots.push(slot);
			else this.byId.set(block.id, { slots: [slot], next: 0 });
		}
		this.remaining = this.slots.length;
	}

	pending(): PendingToolCall[] {
		return this.slots.flatMap(({ matched, toolCall }) =>
			matched ? [] : [{ assistantEntryId: this.assistantEntryId, toolCall }],
		);
	}
}

export interface BranchChange {
	undo(): void;
	redo(): void;
}

export interface PairingChange extends BranchChange {
	exchange?: ToolExchange;
	call?: ToolCall;
}

export class ToolPairing {
	private active?: ToolExchange;

	get openExchange(): ToolExchange | undefined {
		return this.active;
	}

	pending(): PendingToolCall[] {
		return this.active?.pending() ?? [];
	}

	requireComplete(entryId: string): void {
		if (this.active) throw new PendingToolCallsError(entryId, this.pending());
	}

	accept(message: AgentMessage, entryId: string, appending = false, issued?: ToolExchange): PairingChange | undefined {
		if (message.role === "system") return;
		const active = this.active;
		if (message.role === "toolResult") {
			const queue = active?.byId.get(message.toolCallId);
			const slot = queue?.slots[queue.next];
			if (!active || !queue || !slot) {
				throw new SessionProjectionError(entryId, `tool result has no matching call ${message.toolCallId}`);
			}
			if (slot.toolCall.name !== message.toolName) {
				throw new SessionProjectionError(
					entryId,
					`tool result name ${message.toolName} does not match call ${message.toolCallId} (${slot.toolCall.name})`,
				);
			}
			const change = {
				exchange: active,
				call: slot.toolCall,
				undo: () => {
					this.active = active;
					queue.next--;
					slot.matched = false;
					active.remaining++;
				},
				redo: () => {
					queue.next++;
					slot.matched = true;
					active.remaining--;
					this.active = active.remaining ? active : undefined;
				},
			};
			change.redo();
			return change;
		}
		if (appending && message.role !== "assistant") this.requireComplete(entryId);
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
		const exchange = issued ?? new ToolExchange(entryId, message);
		if (exchange.remaining === 0) return;
		// Older journals may contain conversational entries after an interrupted call.
		// They cannot silently close it or start a second exchange with ambiguous results.
		this.requireComplete(entryId);
		this.active = exchange;
		return {
			exchange,
			undo: () => {
				this.active = active;
			},
			redo: () => {
				this.active = exchange;
			},
		};
	}
}
