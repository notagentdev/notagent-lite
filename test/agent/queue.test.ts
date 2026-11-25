import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { InputQueue, type InputReservation } from "../../src/agent/index.ts";

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function reserved(reservation: InputReservation | undefined): InputReservation {
	if (!reservation) throw new Error("Expected an input reservation");
	return reservation;
}

describe("InputQueue", () => {
	it("reserves independently by kind and preserves FIFO when releasing to the front", () => {
		const notify = vi.fn();
		const queue = new InputQueue(notify);
		const first = queue.enqueue("steer", user("same"));
		const second = queue.enqueue("steer", user("same"));
		const followUp = queue.enqueue("followUp", user("follow"));
		const initial = reserved(queue.reserve("steer", "one-at-a-time"));
		expect(initial.items.map(({ id }) => id)).toEqual([first.id]);
		expect(queue.reserve("steer", "all")).toBeUndefined();
		const follow = reserved(queue.reserve("followUp", "all"));
		expect(queue.commit(follow)).toEqual([{ ...followUp, state: "committed" }]);
		const third = queue.enqueue("steer", user("later"));
		queue.release(initial);
		expect(queue.commit(initial)).toEqual([]);
		expect(queue.snapshot()).toEqual([first, second, third]);
		const retry = reserved(queue.reserve("steer", "all"));
		expect(queue.commit(retry).map(({ id }) => id)).toEqual([first.id, second.id, third.id]);
		expect(queue.snapshot()).toEqual([]);
		expect(notify).toHaveBeenCalledTimes(10);
	});

	it("cancels queued and reserved IDs without affecting other entries", () => {
		const queue = new InputQueue();
		const first = queue.enqueue("steer", user("first"));
		const second = queue.enqueue("steer", user("second"));
		const third = queue.enqueue("followUp", user("third"));
		const reservation = reserved(queue.reserve("steer", "all"));
		expect(queue.cancel(third.id)).toEqual({ ...third, state: "cancelled" });
		expect(queue.cancel(first.id)).toEqual({ ...first, state: "cancelled" });
		expect(queue.cancel(first.id)).toBeUndefined();
		expect(queue.commit(reservation)).toEqual([{ ...second, state: "committed" }]);
		expect(queue.cancel(second.id)).toBeUndefined();
		expect(queue.clear()).toEqual([]);
	});

	it("CORE-03 clears queued and reserved items exactly once even during partial admission", () => {
		const queue = new InputQueue();
		const admitted = queue.enqueue("steer", user("admitted"));
		const waiting = queue.enqueue("steer", user("reserved"));
		const queued = queue.enqueue("followUp", user("queued"));
		const reservation = reserved(queue.reserve("steer", "all"));

		expect(queue.commit(reservation, admitted.id)).toEqual({ ...admitted, state: "committed" });
		expect(queue.clear()).toEqual([
			{ ...waiting, state: "cancelled" },
			{ ...queued, state: "cancelled" },
		]);
		expect(queue.commit(reservation, waiting.id)).toBeUndefined();
		queue.release(reservation);
		expect(queue.clear()).toEqual([]);
		expect(queue.enqueue("steer", user("new")).id).toBeGreaterThan(queued.id);
	});

	it("CORE-04 notifies after enqueue so a reentrant clear sees and cancels the new item", () => {
		const seen: number[][] = [];
		const cleared: number[] = [];
		const queue = new InputQueue(() => {
			const ids = queue.snapshot().map(({ id }) => id);
			seen.push(ids);
			if (ids.length > 0) cleared.push(...queue.clear().map(({ id }) => id));
		});
		const item = queue.enqueue("steer", user("clear immediately"));
		expect(seen).toEqual([[item.id], []]);
		expect(cleared).toEqual([item.id]);
		expect(queue.reserve("steer", "all")).toBeUndefined();
	});

	it("CORE-27 drains a large backlog one at a time in FIFO order across head compaction", () => {
		const queue = new InputQueue();
		const items = Array.from({ length: 4096 }, (value, index) => queue.enqueue("followUp", user(String(index))));
		for (const item of items) {
			const next = reserved(queue.reserve("followUp", "one-at-a-time"));
			expect(next.items).toEqual([{ ...item, state: "reserved" }]);
			expect(queue.commit(next, item.id)).toEqual({ ...item, state: "committed" });
		}
		expect(queue.reserve("followUp", "one-at-a-time")).toBeUndefined();
		expect(queue.snapshot()).toEqual([]);
	});

	it("preserves live items in order when reclaiming cancelled slots", () => {
		const queue = new InputQueue();
		const first = queue.enqueue("steer", user("first"));
		const cancelled = Array.from({ length: 2048 }, () => queue.enqueue("steer", user("cancel")));
		const last = queue.enqueue("steer", user("last"));
		for (const { id } of cancelled) queue.cancel(id);
		const reservation = reserved(queue.reserve("steer", "all"));
		expect(queue.commit(reservation).map(({ id }) => id)).toEqual([first.id, last.id]);
	});
});

it("A rejected queued message append restores the original ID and FIFO position", async () => {
	const queue = new InputQueue();
	const durable = queue.enqueue("steer", user("already written"));
	const first = queue.enqueue("steer", user("append fails"));
	const second = queue.enqueue("steer", user("next"));
	const reservation = reserved(queue.reserve("steer", "all"));
	await expect(queue.admit(reservation, durable.id, () => durable.message)).resolves.toBe(durable.message);
	const appended = Promise.withResolvers<never>();
	const admission = queue.admit(reservation, first.id, () => appended.promise);
	const third = queue.enqueue("steer", user("arrived during append"));
	expect(queue.cancel(first.id)).toBeUndefined();
	expect(queue.reserve("steer", "all")).toBeUndefined();
	appended.reject(new Error("append failed"));
	await expect(admission).rejects.toThrow("append failed");
	expect(queue.snapshot()).toEqual([first, second, third]);
	expect(reserved(queue.reserve("steer", "all")).items.map(({ id }) => id)).toEqual([first.id, second.id, third.id]);
});

it.each(["success", "failure"] as const)("Keeps the in-flight item across a clear until append %s", async (outcome) => {
	const queue = new InputQueue();
	const first = queue.enqueue("steer", user("in flight"));
	const second = queue.enqueue("steer", user("clear me"));
	const reservation = reserved(queue.reserve("steer", "all"));
	const appended = Promise.withResolvers<AgentMessage>();
	const admission = queue.admit(reservation, first.id, () => appended.promise);
	expect(queue.clear()).toEqual([{ ...second, state: "cancelled" }]);
	expect(await queue.admit(reservation, second.id, () => second.message)).toBeUndefined();
	queue.release(reservation);
	const later = queue.enqueue("steer", user("entered after clear"));
	if (outcome === "success") {
		appended.resolve(first.message);
		await expect(admission).resolves.toBe(first.message);
		expect(queue.snapshot()).toEqual([later]);
	} else {
		appended.reject(new Error("append failed"));
		await expect(admission).rejects.toThrow("append failed");
		expect(queue.snapshot()).toEqual([first, later]);
	}
});

it("Draining queued messages publishes bounded updates", () => {
	const updates = vi.fn();
	const queue = new InputQueue(updates);
	const items = Array.from({ length: 2048 }, () => queue.enqueue("followUp", user("pending")));
	expect(queue.pendingCount).toBe(items.length);
	updates.mockClear();
	for (const [index, { id }] of items.entries()) {
		const pendingCount = items.length - index;
		const reservation = reserved(queue.reserve("followUp", "one-at-a-time"));
		expect(updates).toHaveBeenLastCalledWith({ type: "reserve", kind: "followUp", pendingCount });
		queue.commit(reservation, id);
		expect(updates).toHaveBeenLastCalledWith({ type: "commit", kind: "followUp", id, pendingCount: pendingCount - 1 });
	}
	expect(updates).toHaveBeenCalledTimes(items.length * 2);
	expect(queue.pendingCount).toBe(0);
});

it("A throwing observer cannot hide a newly created reservation", async () => {
	const thrown = new Error("observer threw");
	const rejected = new Error("observer rejected");
	const report = vi.fn();
	const observer = vi.fn();
	const queue = new InputQueue(observer, report);
	const first = queue.enqueue("steer", user("first"));
	observer.mockImplementationOnce(() => {
		throw thrown;
	});
	observer.mockRejectedValueOnce(rejected);
	const reservation = reserved(queue.reserve("steer", "all"));
	expect(report).toHaveBeenCalledWith(thrown);
	expect(queue.commit(reservation, first.id)).toEqual({ ...first, state: "committed" });
	await vi.waitFor(() => expect(report).toHaveBeenCalledWith(rejected));
	expect(queue.snapshot()).toEqual([]);
});
