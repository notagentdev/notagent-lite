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

interface InterruptedExchange {
	exchange: ToolExchange;
	older?: InterruptedExchange;
	newer?: InterruptedExchange;
}

export class ToolExchange {
	readonly assistantEntryId: string;
	readonly slots: CallSlot[] = [];
	readonly byId = new Map<string, CallQueue>();
	remaining = 0;
	readonly position: number;
	interruption?: InterruptedExchange;

	constructor(assistantEntryId: string, message: Extract<AgentMessage, { role: "assistant" }>, position = 0) {
		this.assistantEntryId = assistantEntryId;
		this.position = position;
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
	private retainedStart = 0;
	private readonly interrupted = new Map<string, ToolExchange[]>();
	private newest?: InterruptedExchange;

	get openExchange(): ToolExchange | undefined {
		return this.active && this.active.position >= this.retainedStart ? this.active : undefined;
	}

	pending(activeOnly = false): PendingToolCall[] {
		const pending = this.openExchange?.pending() ?? [];
		if (activeOnly) return pending;
		for (let node = this.newest; node && node.exchange.position >= this.retainedStart; node = node.older) {
			for (const call of node.exchange.pending()) pending.push(call);
		}
		return pending;
	}

	requireComplete(entryId: string): void {
		const active = this.openExchange;
		if (active) throw new PendingToolCallsError(entryId, active.pending());
	}

	retainFrom(position: number): BranchChange {
		const previous = this.retainedStart;
		this.retainedStart = position;
		return {
			undo: () => {
				this.retainedStart = previous;
			},
			redo: () => {
				this.retainedStart = position;
			},
		};
	}

	// Result lookup is indexed by call ID. The list preserves newest-first recovery order
	// and lets pending() stop at the checkpoint without visiting discarded calls.
	private index(id: string, exchange: ToolExchange): void {
		const stack = this.interrupted.get(id);
		if (stack) stack.push(exchange);
		else this.interrupted.set(id, [exchange]);
	}

	private unindex(id: string): void {
		const stack = this.interrupted.get(id);
		stack?.pop();
		if (stack?.length === 0) this.interrupted.delete(id);
	}

	private link(node: InterruptedExchange): void {
		if (node.older) node.older.newer = node;
		if (node.newer) node.newer.older = node;
		else this.newest = node;
	}

	private unlink(node: InterruptedExchange): void {
		if (node.older) node.older.newer = node.newer;
		if (node.newer) node.newer.older = node.older;
		else this.newest = node.older;
	}

	private waitingFor(id: string, replaying: boolean): ToolExchange | undefined {
		const active = this.active;
		const queue = active?.byId.get(id);
		const waiting = queue && queue.next < queue.slots.length ? active : undefined;
		const interrupted = this.interrupted.get(id)?.at(-1);
		if (waiting && waiting.position >= this.retainedStart) return waiting;
		if (interrupted && interrupted.position >= this.retainedStart) return interrupted;
		// Old journals could append a result beyond a checkpoint. Only the visible
		// projection requires that the call survived that checkpoint.
		return replaying ? (waiting ?? interrupted) : undefined;
	}

	accept(
		message: AgentMessage,
		entryId: string,
		appending = false,
		issued?: ToolExchange,
		replaying = false,
	): PairingChange | undefined {
		if (message.role === "system") return;
		const active = this.active;
		if (message.role === "toolResult") {
			const id = message.toolCallId;
			const exchange = this.waitingFor(id, replaying);
			const queue = exchange?.byId.get(id);
			const slot = queue?.slots[queue.next];
			if (!exchange || !queue || !slot) {
				throw new SessionProjectionError(entryId, `tool result has no matching call ${id}`);
			}
			if (slot.toolCall.name !== message.toolName) {
				throw new SessionProjectionError(
					entryId,
					`tool result name ${message.toolName} does not match call ${id} (${slot.toolCall.name})`,
				);
			}
			const finishedId = exchange !== active && queue.next + 1 === queue.slots.length;
			const finished = exchange.remaining === 1 ? exchange.interruption : undefined;
			const change = {
				exchange,
				call: slot.toolCall,
				undo: () => {
					this.active = active;
					queue.next--;
					slot.matched = false;
					exchange.remaining++;
					if (finishedId) this.index(id, exchange);
					if (finished) this.link(finished);
				},
				redo: () => {
					queue.next++;
					slot.matched = true;
					exchange.remaining--;
					if (finishedId) this.unindex(id);
					if (finished) this.unlink(finished);
					this.active = active?.remaining ? active : undefined;
				},
			};
			change.redo();
			return change;
		}
		if (appending && message.role !== "assistant") this.requireComplete(entryId);
		if (message.role !== "assistant") return;
		const issues = message.stopReason !== "error" && message.stopReason !== "aborted";
		const issue = issues ? (issued ?? new ToolExchange(entryId, message)) : undefined;
		const exchange = issue?.remaining ? issue : undefined;
		if (!exchange && !active) return;
		// Old journals could issue a new exchange immediately. Its predecessor still
		// accepts a recorded result, while recovery follows explicit interruption.
		if (appending && exchange) this.requireComplete(entryId);
		const interruptedIds: string[] = [];
		if (active) {
			for (const [id, queue] of active.byId) {
				if (queue.next < queue.slots.length) interruptedIds.push(id);
			}
		}
		const interruption = active && !exchange ? { exchange: active, older: this.newest } : undefined;
		const change = {
			exchange,
			undo: () => {
				this.active = active;
				if (active) {
					for (const id of interruptedIds) this.unindex(id);
					active.interruption = undefined;
				}
				if (interruption) this.unlink(interruption);
			},
			redo: () => {
				this.active = exchange;
				if (active) {
					for (const id of interruptedIds) this.index(id, active);
					active.interruption = interruption;
				}
				if (interruption) this.link(interruption);
			},
		};
		change.redo();
		return change;
	}
}
