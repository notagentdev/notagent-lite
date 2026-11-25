import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { InputItem, InputKind, InputMode, InputReservation, InputState } from "./types.ts";

interface Lane {
	ids: number[];
	head: number;
	size: number;
	active?: { token: InputReservation; start: number; remaining: Set<number> };
}

export class InputQueue {
	private nextId = 1;
	private readonly pending = new Map<number, InputItem<"queued" | "reserved">>();
	private readonly lanes: Record<InputKind, Lane> = {
		steer: { ids: [], head: 0, size: 0 },
		followUp: { ids: [], head: 0, size: 0 },
	};
	private readonly onChange?: () => void;

	constructor(onChange?: () => void) {
		this.onChange = onChange;
	}

	enqueue(kind: InputKind, message: AgentMessage): InputItem<"queued"> {
		const item = Object.freeze({ id: this.nextId++, kind, message, state: "queued" as const });
		this.pending.set(item.id, item);
		const lane = this.lanes[kind];
		lane.ids.push(item.id);
		lane.size++;
		this.onChange?.();
		return item;
	}

	reserve(kind: InputKind, mode: InputMode): InputReservation | undefined {
		const lane = this.lanes[kind];
		if (lane.active) return undefined;
		this.compact(lane);
		const start = lane.head;
		const items: InputItem<"reserved">[] = [];
		while (lane.head < lane.ids.length) {
			const id = lane.ids[lane.head++];
			const item = id === undefined ? undefined : this.pending.get(id);
			if (!item) continue;
			const reserved = this.withState(item, "reserved");
			this.pending.set(item.id, reserved);
			items.push(reserved);
			if (mode === "one-at-a-time") break;
		}
		if (items.length === 0) return undefined;
		const token = Object.freeze({ kind, items: Object.freeze(items) });
		lane.active = { token, start, remaining: new Set(items.map((item) => item.id)) };
		this.onChange?.();
		return token;
	}

	commit(reservation: InputReservation): InputItem<"committed">[];
	commit(reservation: InputReservation, id: number): InputItem<"committed"> | undefined;
	commit(reservation: InputReservation, id?: number): InputItem<"committed">[] | InputItem<"committed"> | undefined {
		const lane = this.lanes[reservation.kind];
		const active = lane.active;
		if (active?.token !== reservation) return id === undefined ? [] : undefined;
		const committed: InputItem<"committed">[] = [];
		for (const itemId of id === undefined ? active.remaining : [id]) {
			if (!active.remaining.delete(itemId)) continue;
			const item = this.pending.get(itemId);
			if (!item) continue;
			this.pending.delete(itemId);
			lane.size--;
			committed.push(this.withState(item, "committed"));
		}
		if (active.remaining.size === 0) lane.active = undefined;
		if (committed.length > 0) this.onChange?.();
		return id === undefined ? committed : committed[0];
	}

	release(reservation: InputReservation): void {
		const lane = this.lanes[reservation.kind];
		const active = lane.active;
		if (active?.token !== reservation) return;
		for (const id of active.remaining) {
			const item = this.pending.get(id);
			if (item) this.pending.set(id, this.withState(item, "queued"));
		}
		lane.head = active.start;
		lane.active = undefined;
		this.onChange?.();
	}

	cancel(id: number): InputItem<"cancelled"> | undefined {
		const item = this.pending.get(id);
		if (!item) return undefined;
		this.pending.delete(id);
		const lane = this.lanes[item.kind];
		if (lane.active?.remaining.delete(id) && lane.active.remaining.size === 0) lane.active = undefined;
		lane.size--;
		if (!lane.active) this.compact(lane);
		this.onChange?.();
		return this.withState(item, "cancelled");
	}

	clear(): InputItem<"cancelled">[] {
		const cancelled = Array.from(this.pending.values(), (item) => this.withState(item, "cancelled"));
		this.pending.clear();
		for (const lane of Object.values(this.lanes)) {
			lane.ids = [];
			lane.head = 0;
			lane.size = 0;
			lane.active = undefined;
		}
		if (cancelled.length > 0) this.onChange?.();
		return cancelled;
	}

	snapshot(): InputItem<"queued" | "reserved">[] {
		return Array.from(this.pending.values());
	}

	private withState<State extends InputState>(item: InputItem, state: State): InputItem<State> {
		return Object.freeze({ ...item, state });
	}

	private compact(lane: Lane): void {
		// Retain the cursor while draining. Reclaim consumed and cancelled slots in
		// bulk once they outnumber the live items.
		if (lane.ids.length >= 1024 && lane.size * 2 <= lane.ids.length) {
			lane.ids = lane.ids.filter((id, index) => index >= lane.head && this.pending.has(id));
			lane.head = 0;
		}
	}
}
