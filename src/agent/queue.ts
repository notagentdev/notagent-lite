import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createObserver } from "./observe.ts";
import type {
	Awaitable,
	InputItem,
	InputKind,
	InputMode,
	InputQueueUpdate,
	InputReservation,
	InputState,
} from "./types.ts";

interface Lane {
	ids: number[];
	head: number;
	size: number;
	active?: {
		token: InputReservation;
		start: number;
		remaining: Set<number>;
		admitting?: number;
		releaseRequested?: boolean;
	};
}

export class InputQueue {
	private nextId = 1;
	private readonly pending = new Map<number, InputItem<"queued" | "reserved">>();
	private readonly lanes: Record<InputKind, Lane> = {
		steer: { ids: [], head: 0, size: 0 },
		followUp: { ids: [], head: 0, size: 0 },
	};
	private readonly publish: (update: InputQueueUpdate) => void;

	constructor(
		onChange?: (update: InputQueueUpdate) => Awaitable<void>,
		reportObserverError?: (error: unknown) => Awaitable<void>,
	) {
		this.publish = createObserver(onChange, reportObserverError);
	}

	get pendingCount(): number {
		return this.pending.size;
	}

	enqueue(kind: InputKind, message: AgentMessage): InputItem<"queued"> {
		const item = Object.freeze({ id: this.nextId++, kind, message, state: "queued" as const });
		this.pending.set(item.id, item);
		const lane = this.lanes[kind];
		lane.ids.push(item.id);
		lane.size++;
		this.publish({ type: "enqueue", kind, id: item.id, pendingCount: this.pendingCount });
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
		this.publish({ type: "reserve", kind, pendingCount: this.pendingCount });
		return token;
	}

	commit(reservation: InputReservation): InputItem<"committed">[];
	commit(reservation: InputReservation, id: number): InputItem<"committed"> | undefined;
	commit(reservation: InputReservation, id?: number): InputItem<"committed">[] | InputItem<"committed"> | undefined {
		const lane = this.lanes[reservation.kind];
		const active = lane.active;
		if (active?.token !== reservation || active.admitting !== undefined) return id === undefined ? [] : undefined;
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
		if (committed.length > 0)
			this.publish({ type: "commit", kind: reservation.kind, id, pendingCount: this.pendingCount });
		return id === undefined ? committed : committed[0];
	}

	/**
	 * Protect an item from cancellation while the append is in flight. A rejected
	 * append releases the reservation and restores its remaining items in place.
	 */
	async admit<T>(reservation: InputReservation, id: number, append: () => Awaitable<T>): Promise<T | undefined> {
		const active = this.lanes[reservation.kind].active;
		if (
			active?.token !== reservation ||
			active.admitting !== undefined ||
			active.releaseRequested ||
			!active.remaining.has(id)
		)
			return undefined;
		active.admitting = id;
		let result: T;
		try {
			result = await append();
		} catch (error) {
			active.admitting = undefined;
			this.release(reservation);
			throw error;
		}
		active.admitting = undefined;
		this.commit(reservation, id);
		if (active.releaseRequested) this.release(reservation);
		return result;
	}

	release(reservation: InputReservation): void {
		const lane = this.lanes[reservation.kind];
		const active = lane.active;
		if (active?.token !== reservation) return;
		if (active.admitting !== undefined) {
			active.releaseRequested = true;
			return;
		}
		for (const id of active.remaining) {
			const item = this.pending.get(id);
			if (item) this.pending.set(id, this.withState(item, "queued"));
		}
		lane.head = active.start;
		lane.active = undefined;
		this.publish({ type: "release", kind: reservation.kind, pendingCount: this.pendingCount });
	}

	cancel(id: number): InputItem<"cancelled"> | undefined {
		const item = this.pending.get(id);
		if (!item) return undefined;
		const lane = this.lanes[item.kind];
		if (lane.active?.admitting === id) return undefined;
		this.pending.delete(id);
		if (lane.active?.remaining.delete(id) && lane.active.remaining.size === 0) lane.active = undefined;
		lane.size--;
		if (!lane.active) this.compact(lane);
		this.publish({ type: "cancel", kind: item.kind, id, pendingCount: this.pendingCount });
		return this.withState(item, "cancelled");
	}

	clear(keep?: (message: AgentMessage) => boolean): InputItem<"cancelled">[] {
		const cancelled: InputItem<"cancelled">[] = [];
		for (const item of this.pending.values()) {
			const lane = this.lanes[item.kind];
			if (lane.active?.admitting === item.id || keep?.(item.message)) continue;
			this.pending.delete(item.id);
			lane.active?.remaining.delete(item.id);
			lane.size--;
			cancelled.push(this.withState(item, "cancelled"));
		}
		for (const lane of Object.values(this.lanes)) {
			if (lane.active?.admitting !== undefined) continue;
			if (lane.size) {
				if (lane.active && !lane.active.remaining.size) lane.active = undefined;
				continue;
			}
			lane.ids = [];
			lane.head = 0;
			lane.active = undefined;
		}
		if (cancelled.length > 0) this.publish({ type: "clear", pendingCount: this.pendingCount });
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
