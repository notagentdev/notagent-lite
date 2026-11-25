import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import { foldReplacements, planFold, planUnfold } from "../../src/fold/index.ts";
import { buildSessionProjection } from "../../src/session/index.ts";
import type { SessionEntry } from "../../src/session/types.ts";
import {
	addCompaction,
	addCustom,
	addFold,
	addMessage,
	addReminder,
	addStep,
	addUnfold,
	assistant,
	branchOf,
	createLog,
	type Log,
	moveLeaf,
	project,
	toolResult,
	user,
} from "./fixtures.ts";
import { ADAPTERS, type Adapter, buildPayload, conversation, frame, TOOLS } from "./payload.ts";

const BIG = "x".repeat(4000);
const REMINDER_TEXT = "[Context reminder: an older standing reminder]";

/**
 * A session after a compaction whose retained part holds a grouped tool exchange, followed by adjacent user
 * messages, an older standing reminder, three large finished steps (one with parallel calls, one preceded by
 * a user message), a small finished step and the newest step `now`, which calls context_fold.
 */
function scenario(): Log {
	const log = createLog();
	addMessage(log, "u0", user("old task"));
	addMessage(log, "a0", assistant("old step", [{ id: "call-0a" }, { id: "call-0b" }]));
	addMessage(log, "r0a", toolResult("call-0a", "old result a"));
	addMessage(log, "r0b", toolResult("call-0b", "old result b"));
	addCompaction(log, "k1", "u0", "summary of the older work");
	addMessage(log, "u1", user("new task"));
	addMessage(log, "u1b", user("more detail"));
	addReminder(log, "n0", REMINDER_TEXT);
	addStep(log, "a1", BIG);
	addMessage(log, "a2", assistant("parallel", [{ id: "call-2a" }, { id: "call-2b" }]));
	addMessage(log, "r2a", toolResult("call-2a", BIG));
	addMessage(log, "r2b", toolResult("call-2b", BIG));
	addMessage(log, "u2", user("user inside range"));
	addStep(log, "a3", BIG);
	addStep(log, "a4", "small finished step");
	addMessage(log, "now", assistant("now", [{ id: "call-now", name: "context_fold" }]));
	return log;
}

/** Plans a fold against the branch, records it and the fold call's result, as the runtime does. */
function recordFold(log: Log, foldId: string, from: string, to: string, summary: string): void {
	const result = planFold(branchOf(log), { from, to, summary });
	if (!result.ok) throw new Error(result.error);
	addFold(log, foldId, result.plan.data);
}

function finishCall(log: Log, resultId: string, callId: string): void {
	addMessage(log, resultId, toolResult(callId, "folded", "context_fold"));
}

/** A new step that calls context_fold, so the next fold has a newest step to exclude. */
function nextCall(log: Log, id: string): void {
	addMessage(log, id, assistant(id, [{ id: `call-${id}`, name: "context_fold" }]));
}

async function items(adapter: Adapter, log: Log): Promise<string[]> {
	return conversation(adapter, await buildPayload(adapter, project(log)));
}

function commonPrefix(a: readonly string[], b: readonly string[]): number {
	let length = 0;
	while (length < a.length && length < b.length && a[length] === b[length]) length++;
	return length;
}

function firstIndexContaining(list: readonly string[], text: string): number {
	return list.findIndex((item) => item.includes(text));
}

/** Every tool call id (`call-…`) in the conversation appears in at least two items: the call and its result. */
function expectPairedToolCalls(list: readonly string[]): void {
	const itemsById = new Map<string, number>();
	for (const item of list) {
		for (const id of new Set(item.match(/call-[0-9a-z]+/g) ?? [])) itemsById.set(id, (itemsById.get(id) ?? 0) + 1);
	}
	for (const [id, count] of itemsById) expect({ id, count: count >= 2 }).toEqual({ id, count: true });
}

describe.each(ADAPTERS)("prompt cache through $api", (adapter) => {
	it("builds byte-identical requests from identical entries, also after a reload", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		const first = await buildPayload(adapter, project(log));
		const second = await buildPayload(adapter, project(log));
		const reloaded: Log = {
			entries: log.entries.map((entry): SessionEntry => JSON.parse(JSON.stringify(entry))),
			leaf: log.leaf,
		};
		const third = await buildPayload(adapter, project(reloaded));
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		expect(JSON.stringify(third)).toBe(JSON.stringify(first));
	});

	it("keeps everything before a plain fold's start byte-identical and replaces the range as specified", async () => {
		const log = scenario();
		const before = await buildPayload(adapter, project(log));
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		const after = await buildPayload(adapter, project(log));
		const beforeItems = conversation(adapter, before);
		const afterItems = conversation(adapter, after);

		const start = firstIndexContaining(beforeItems, "step a1");
		const prefix = beforeItems.slice(0, start).join("\n");
		for (const text of ["summary of the older work", "old task", "call-0a", "call-0b", "new task", "more detail"]) {
			expect(prefix).toContain(text);
		}
		expect(prefix).toContain(REMINDER_TEXT);
		expect(commonPrefix(beforeItems, afterItems)).toBe(start);

		expect(afterItems[start]).toContain("user inside range");
		expect(afterItems[start + 1]).toContain("[Folded context f1:");
		expect(afterItems[start + 1]).toContain("folded summary");
		expect(afterItems.filter((item) => item.includes("[Folded context"))).toHaveLength(1);
		const tail = afterItems.slice(start + 2).join("\n");
		for (const gone of ["step a1", "call-2a", "step a3"]) expect(afterItems.join("\n")).not.toContain(gone);
		for (const kept of ["small finished step", "call-a4", "call-now", "folded"]) expect(tail).toContain(kept);
		expectPairedToolCalls(afterItems);
		expect(frame(adapter, after)).toBe(frame(adapter, before));
	});

	it("keeps the prefix byte-identical with the prompt cache disabled too", async () => {
		const log = scenario();
		const before = conversation(adapter, await buildPayload(adapter, project(log), "none"));
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		const after = conversation(adapter, await buildPayload(adapter, project(log), "none"));
		expect(commonPrefix(before, after)).toBe(firstIndexContaining(before, "step a1"));
		expect(after.join("\n")).not.toContain("cache_control");
	});

	it("advances the frontier with consecutive folds and leaves the earlier summary untouched", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a2", "first summary");
		finishCall(log, "r-now", "call-now");
		addStep(log, "a5", "y".repeat(400));
		nextCall(log, "now2");
		const before = await items(adapter, log);
		recordFold(log, "f2", "a3", "a4", "second summary");
		finishCall(log, "r-now2", "call-now2");
		const after = await items(adapter, log);

		const firstSummary = firstIndexContaining(before, "[Folded context f1:");
		expect(firstSummary).toBeGreaterThan(0);
		const secondStart = firstIndexContaining(before, "step a3");
		expect(secondStart).toBeGreaterThan(firstSummary);
		expect(commonPrefix(before, after)).toBe(secondStart);
		expect(after[firstSummary]).toBe(before[firstSummary]);
		expect(after.filter((item) => item.includes("[Folded context"))).toHaveLength(2);
		expectPairedToolCalls(after);
	});

	it("rewrites exactly its own range when a fold is extended", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a2", "first summary");
		finishCall(log, "r-now", "call-now");
		nextCall(log, "now2");
		const before = await items(adapter, log);
		recordFold(log, "f2", "f1", "a3", "extended summary");
		finishCall(log, "r-now2", "call-now2");
		const after = await items(adapter, log);

		const foldStart = firstIndexContaining(before, "[Folded context f1:");
		expect(commonPrefix(before, after)).toBe(foldStart);
		expect(after[foldStart]).toContain("user inside range");
		expect(after[foldStart + 1]).toContain("[Folded context f2:");
		expect(after.join("\n")).not.toContain("[Folded context f1:");
		expect(after.join("\n")).not.toContain("step a3");
		expectPairedToolCalls(after);
	});

	it("restores the original messages on unfold, exactly as if the fold had never applied", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		nextCall(log, "now2");
		const planned = planUnfold(branchOf(log), "f1");
		if (!planned.ok) throw new Error(planned.error);
		addUnfold(log, "x1", "f1");
		finishCall(log, "r-now2", "call-now2");
		const restored = await items(adapter, log);
		const unfoldedView = buildSessionProjection(log.entries, log.leaf).messages;
		expect(restored).toEqual(conversation(adapter, await buildPayload(adapter, unfoldedView)));
		expect(restored.join("\n")).toContain("step a1");
		expectPairedToolCalls(restored);
	});

	it("brings an inner fold back when the fold covering it is unfolded", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a2", "inner summary");
		finishCall(log, "r-now", "call-now");
		nextCall(log, "now2");
		recordFold(log, "f2", "f1", "a3", "outer summary");
		finishCall(log, "r-now2", "call-now2");
		nextCall(log, "now3");
		addUnfold(log, "x1", "f2");
		finishCall(log, "r-now3", "call-now3");
		const text = (await items(adapter, log)).join("\n");
		expect(text).toContain("inner summary");
		expect(text).not.toContain("outer summary");
		expect(text).toContain("step a3");
	});

	it("leaves the request unchanged when a call is rejected or a record in the file is malformed", async () => {
		const log = scenario();
		const before = await buildPayload(adapter, project(log));
		const branch = branchOf(log);
		const rejected = [
			planFold(branch, { from: "a2", to: "a3", summary: "out of order" }),
			planFold(branch, { from: "a3", to: "a1", summary: "reversed" }),
			planFold(branch, { from: "a1", to: "a3", summary: "   " }),
			planFold(branch, { from: "a1", to: "now", summary: "newest step" }),
			planFold(branch, { from: "a0", to: "a3", summary: "before the compaction" }),
			planFold(branch, { from: "a1", to: "a1", summary: "tail guard" }),
			planUnfold(branch, "f9"),
		];
		expect(rejected.map((result) => result.ok)).toEqual(rejected.map(() => false));
		addCustom(log, "bad1", "context_fold", { firstEntryId: "a1", lastEntryId: 3, summary: "malformed" });
		addCustom(log, "bad2", "context_fold", { firstEntryId: "a0", lastEntryId: "r0b", summary: "retained part" });
		addCustom(log, "bad3", "context_fold", { firstEntryId: "a3", lastEntryId: "a1", summary: "reversed" });
		addCustom(log, "bad4", "context_fold", { firstEntryId: "a1", lastEntryId: "bad5", summary: "forward" });
		const after = await buildPayload(adapter, project(log));
		expect(JSON.stringify(after)).toBe(JSON.stringify(before));
	});

	it("never folds entries retained across a compaction", async () => {
		const log = createLog();
		addMessage(log, "u1", user("task"));
		addStep(log, "a1", BIG);
		addStep(log, "a2", BIG);
		addStep(log, "a3", "small");
		nextCall(log, "now");
		recordFold(log, "f1", "a1", "a2", "folded before the compaction");
		finishCall(log, "r-now", "call-now");
		addCompaction(log, "k1", "a1", "compacted");
		addStep(log, "a4", "after the compaction");
		const text = (await items(adapter, log)).join("\n");
		expect(foldReplacements(branchOf(log))).toEqual([]);
		expect(text).toContain("step a1");
		expect(text).not.toContain("folded before the compaction");
	});

	it("applies only the folds recorded on the selected branch", async () => {
		const log = scenario();
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		const folded = await items(adapter, log);
		moveLeaf(log, "now");
		addMessage(log, "r-now-b", toolResult("call-now", "other branch", "context_fold"));
		const sibling = await items(adapter, log);
		const withoutFolds = buildSessionProjection(log.entries, log.leaf).messages;
		expect(sibling).toEqual(conversation(adapter, await buildPayload(adapter, withoutFolds)));
		expect(sibling.join("\n")).toContain("step a1");
		expect(sibling.join("\n")).not.toContain("[Folded context");
		moveLeaf(log, "r-now");
		expect(await items(adapter, log)).toEqual(folded);
	});
});

describe("system and tool state", () => {
	it("does not change the normalized system and tool frame when a fold spans an update", async () => {
		const log = createLog();
		addMessage(log, "s0", { role: "system", content: "old system", toolsAdded: TOOLS.slice(0, 1), timestamp: 0 });
		addMessage(log, "u1", user("task"));
		addStep(log, "a1", BIG);
		addMessage(log, "s1", {
			role: "system",
			content: "new system",
			toolsAdded: TOOLS.slice(1),
			timestamp: 5,
		});
		addStep(log, "a2", BIG);
		addStep(log, "a3", "small");
		addMessage(log, "now", assistant("now", [{ id: "call-now", name: "context_fold" }]));
		const before = project(log);
		recordFold(log, "f1", "a1", "a2", "folded across the update");
		const after = project(log);
		expect(JSON.stringify(getCurrentSystemMessage(after))).toBe(JSON.stringify(getCurrentSystemMessage(before)));
		expect(JSON.stringify(getCurrentSystemMessage(after))).toContain("new system");
		for (const adapter of ADAPTERS) {
			const framed = (messages: typeof before) => buildPayload(adapter, messages, "short", "transcript");
			const beforePayload = await framed(before);
			const afterPayload = await framed(after);
			expect(frame(adapter, afterPayload)).toBe(frame(adapter, beforePayload));
			expect(conversation(adapter, afterPayload).join("\n")).toContain("folded across the update");
		}
	});
});

describe("anthropic cache markers", () => {
	const anthropic = ADAPTERS.find((adapter) => adapter.api === "anthropic-messages");

	it("stay within the provider's budget of four after a fold", async () => {
		if (anthropic === undefined) throw new Error("anthropic adapter missing");
		const log = scenario();
		recordFold(log, "f1", "a1", "a3", "folded summary");
		finishCall(log, "r-now", "call-now");
		const payload = JSON.stringify(await buildPayload(anthropic, project(log)));
		const markers = payload.match(/"cache_control"/g) ?? [];
		expect(markers.length).toBeGreaterThan(0);
		expect(markers.length).toBeLessThanOrEqual(4);
	});
});
