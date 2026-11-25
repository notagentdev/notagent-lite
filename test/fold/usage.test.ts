import type { Usage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { analyzeFolds, contextTokensSinceUsage, FoldAnalysis, planFold } from "../../src/fold/index.ts";
import { foldMessage } from "../../src/fold/message.ts";
import { estimateTokens } from "../../src/session/index.ts";
import type { SessionEntry } from "../../src/session/types.ts";
import {
	addCompaction,
	addFold,
	addMessage,
	addStep,
	addUnfold,
	assistant,
	branchOf,
	createLog,
	type Log,
	messageTokens,
	toolResult,
	user,
} from "./fixtures.ts";

function usage(totalTokens: number): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function call(log: Log, id: string, total: number): void {
	addMessage(log, id, { ...assistant(id, [{ id: `call-${id}`, name: "context_fold" }]), usage: usage(total) });
}

function finish(log: Log, id: string): void {
	addMessage(log, `r-${id}`, toolResult(`call-${id}`, "done", "context_fold"));
}

/** u1, large steps a1 and a2, a small a3, then `now` (usage 10000) folds a1..a2. */
function folded(): { log: Log; saved: number } {
	const log = createLog();
	addMessage(log, "u1", user("task"));
	addStep(log, "a1", "x".repeat(4000));
	addStep(log, "a2", "x".repeat(4000));
	addStep(log, "a3", "small");
	call(log, "now", 10_000);
	const result = planFold(branchOf(log), { from: "a1", to: "a2", summary: "what a1 and a2 found" });
	if (!result.ok) throw new Error(result.error);
	const removed = messageTokens(branchOf(log).slice(1, 5));
	addFold(log, "f1", result.plan.data);
	const fold = log.entries.find((entry) => entry.id === "r-a2");
	const summary = estimateTokens(foldMessage("f1", result.plan.data, fold?.timestamp ?? ""));
	finish(log, "now");
	return { log, saved: removed - summary };
}

describe("context size after provider usage", () => {
	it("subtracts a fold recorded after the usage-bearing request exactly once", () => {
		const { log, saved } = folded();
		const tail = messageTokens(branchOf(log).slice(-1));
		expect(contextTokensSinceUsage(branchOf(log), "now", usage(10_000))).toBe(10_000 - saved + tail);
	});

	it("does not subtract a fold the usage-bearing request already reflected", () => {
		const { log } = folded();
		call(log, "b1", 7000);
		finish(log, "b1");
		const tail = messageTokens(branchOf(log).slice(-1));
		expect(contextTokensSinceUsage(branchOf(log), "b1", usage(7000))).toBe(7000 + tail);
		const analysis = new FoldAnalysis().update(branchOf(log));
		expect(contextTokensSinceUsage(analysis, "b1", usage(7000))).toBe(7000 + tail);
	});

	it("adds the restored history back after an unfold", () => {
		const { log, saved } = folded();
		call(log, "b1", 7000);
		addUnfold(log, "x1", "f1");
		finish(log, "b1");
		const tail = messageTokens(branchOf(log).slice(-1));
		expect(contextTokensSinceUsage(branchOf(log), "b1", usage(7000))).toBe(7000 + saved + tail);
	});

	it("gives the same estimate after a resume from the saved entries", () => {
		const { log } = folded();
		call(log, "b1", 7000);
		finish(log, "b1");
		const reloaded = log.entries.map((entry): SessionEntry => JSON.parse(JSON.stringify(entry)));
		const resumed = analyzeFolds(branchOf({ entries: reloaded, leaf: log.leaf }));
		expect(contextTokensSinceUsage(resumed, "b1", usage(7000))).toBe(
			contextTokensSinceUsage(branchOf(log), "b1", usage(7000)),
		);
	});

	it("cannot anchor on an unknown entry, an entry before the compaction or a usage without tokens", () => {
		const { log } = folded();
		expect(contextTokensSinceUsage(branchOf(log), "missing", usage(10))).toBeUndefined();
		expect(contextTokensSinceUsage(branchOf(log), "now", usage(0))).toBeUndefined();
		addCompaction(log, "k1", "a3", "compacted");
		expect(contextTokensSinceUsage(branchOf(log), "now", usage(10))).toBeUndefined();
	});
});
