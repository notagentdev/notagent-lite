import { describe, expect, it } from "vitest";
import { activeFolds, foldableSteps } from "../../src/fold/index.ts";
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

function record(firstEntryId: string, lastEntryId: string, summary = "summary") {
	return { firstEntryId, lastEntryId, summary, steps: 1, foldedTokens: 10 };
}

/** u1, then steps a1..a<count>, each with its result r-a<n>. */
function logWithSteps(count: number): Log {
	const log = createLog();
	addMessage(log, "u1", user("find the bug"));
	for (let index = 1; index <= count; index++) addStep(log, `a${index}`, `result ${index}`);
	return log;
}

describe("foldable steps", () => {
	it("pairs each assistant entry with its tool results and excludes the newest step", () => {
		const log = logWithSteps(3);
		const steps = foldableSteps(branchOf(log));
		expect(steps.map((step) => [step.id, step.lastEntryId])).toEqual([
			["a1", "r-a1"],
			["a2", "r-a2"],
		]);
	});

	it("excludes the newest assistant step even when a later user message closed it", () => {
		const log = logWithSteps(2);
		addMessage(log, "u2", user("thanks"));
		expect(foldableSteps(branchOf(log)).map((step) => step.id)).toEqual(["a1"]);
	});

	it("keeps parallel tool results in one step and lets custom entries and reminders pass through", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addMessage(log, "a1", assistant("two calls", [{ id: "c1" }, { id: "c2" }]));
		addMessage(log, "r1", toolResult("c1", "one"));
		addReminder(log, "n1", "reminder");
		addMessage(log, "r2", toolResult("c2", "two"));
		addStep(log, "a2", "newest");
		const [step] = foldableSteps(branchOf(log));
		expect(step).toMatchObject({ id: "a1", lastEntryId: "r2", start: 1, end: 4 });
	});

	it("sums the token estimates of the assistant and its results", () => {
		const log = createLog();
		addMessage(log, "a1", assistant("x", [{ id: "c1", arguments: { pattern: "p" } }]));
		addMessage(log, "r1", toolResult("c1", "a".repeat(400)));
		addStep(log, "a2", "newest");
		const [step] = foldableSteps(branchOf(log));
		// thinking "thinking about x" (16) + text "x" (1) + "grep" (4) + {"pattern":"p"} (15) = 36 chars -> 9; result 100.
		expect(step?.tokens).toBe(109);
	});

	it("previews tool names and the first non-empty text, whitespace collapsed and clipped to 70 characters", () => {
		const log = createLog();
		const long = `  first   line\n${"é".repeat(100)}`;
		addMessage(log, "a1", {
			...assistant("ignored", [
				{ id: "c1", name: "read" },
				{ id: "c2", name: "grep" },
			]),
			content: [
				{ type: "text", text: "   " },
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "text", text: long },
				{ type: "toolCall", id: "c2", name: "grep", arguments: {} },
			],
		});
		addMessage(log, "r1", toolResult("c1", "x"));
		addMessage(log, "r2", toolResult("c2", "y"));
		addStep(log, "a2", "newest");
		const [step] = foldableSteps(branchOf(log));
		expect(step?.preview).toBe(`read, grep | first line ${"é".repeat(59)}`);
	});

	it("previews only the text when no tool was called", () => {
		const log = createLog();
		addMessage(log, "a1", assistant("plain answer"));
		addStep(log, "a2", "newest");
		expect(foldableSteps(branchOf(log))[0]?.preview).toBe("plain answer");
	});

	it("starts after the newest compaction, so retained entries before it are never foldable", () => {
		const log = logWithSteps(3);
		addCompaction(log, "c1", "a2", "compacted");
		addStep(log, "a4", "after");
		addStep(log, "a5", "newest");
		expect(foldableSteps(branchOf(log)).map((step) => step.id)).toEqual(["a4"]);
	});

	it("leaves out steps that a fold in force covers", () => {
		const log = logWithSteps(4);
		addFold(log, "f1", record("a1", "r-a2"));
		expect(foldableSteps(branchOf(log)).map((step) => step.id)).toEqual(["a3"]);
	});
});

describe("folds in force", () => {
	it("resolves a recorded fold to its branch indices", () => {
		const log = logWithSteps(3);
		addFold(log, "f1", record("a1", "r-a2"));
		expect(activeFolds(branchOf(log))).toMatchObject([
			{
				id: "f1",
				record: record("a1", "r-a2"),
				start: 1,
				end: 4,
				endTimestamp: "2026-01-01T00:00:04.000Z",
				covered: [],
			},
		]);
	});

	it("defaults omitted counts to zero", () => {
		const log = logWithSteps(3);
		addCustom(log, "f1", "context_fold", { firstEntryId: "a1", lastEntryId: "r-a1", summary: "s" });
		expect(activeFolds(branchOf(log))[0]?.record).toEqual({
			firstEntryId: "a1",
			lastEntryId: "r-a1",
			summary: "s",
			steps: 0,
			foldedTokens: 0,
		});
	});

	it("ignores malformed records", () => {
		const log = logWithSteps(3);
		addCustom(log, "f1", "context_fold", { firstEntryId: "a1", lastEntryId: 7, summary: "s" });
		addCustom(log, "f2", "context_fold", { firstEntryId: "a1", lastEntryId: "r-a1", summary: "s", steps: -1 });
		addCustom(log, "f3", "context_fold", "not an object");
		addCustom(log, "f4", "context_fold", { firstEntryId: "a1", lastEntryId: "r-a1" });
		addCustom(log, "u1x", "context_unfold", { foldId: 3 });
		expect(activeFolds(branchOf(log))).toEqual([]);
	});

	it("ignores missing endpoints, reversed ranges and ranges that reach the record itself", () => {
		const log = logWithSteps(3);
		addFold(log, "f1", record("missing", "r-a1"));
		addFold(log, "f2", record("r-a2", "a1"));
		addFold(log, "f3", record("a1", "f3"));
		addFold(log, "f4", record("a1", "f5"));
		addFold(log, "f5", record("a1", "r-a1"));
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f5"]);
	});

	it("lets a containing fold replace the folds inside it and ignores a partial overlap", () => {
		const log = logWithSteps(5);
		addFold(log, "f1", record("a1", "r-a1"));
		addFold(log, "f2", record("a2", "r-a2"));
		addFold(log, "f3", record("a2", "r-a3"));
		addFold(log, "f4", record("a1", "r-a2"));
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f1", "f3"]);
	});

	it("ignores a hand-edited fold that would separate a tool call from its result", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addMessage(log, "a1", assistant("two calls", [{ id: "c1" }, { id: "c2" }]));
		addMessage(log, "r1", toolResult("c1", "one"));
		addMessage(log, "r2", toolResult("c2", "two"));
		addStep(log, "a2", "newest");
		addFold(log, "f1", record("a1", "r1"));
		expect(activeFolds(branchOf(log))).toEqual([]);
		expect(() => project(log)).not.toThrow();
	});

	it("brings a covered fold back when the covering fold is unfolded", () => {
		const log = logWithSteps(4);
		addFold(log, "f1", record("a1", "r-a1"));
		addFold(log, "f2", record("a1", "r-a2"));
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f2"]);
		addUnfold(log, "x1", "f2");
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f1"]);
	});

	it("ignores an unfold recorded before the fold it names", () => {
		const log = logWithSteps(3);
		addUnfold(log, "x1", "f1");
		addFold(log, "f1", record("a1", "r-a1"));
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f1"]);
	});

	it("ignores saved folds over the newest step or with blank summaries", () => {
		const log = logWithSteps(3);
		addFold(log, "f1", { ...record("a1", "r-a1"), summary: " \n " });
		addFold(log, "f2", record("a3", "r-a3"));
		addFold(log, "f3", record("a1", "r-a3"));
		expect(activeFolds(branchOf(log))).toEqual([]);
		expect(project(log).filter((message) => message.role === "custom")).toEqual([]);
	});

	it("ignores a saved fold whose range does not start and end on whole steps", () => {
		const log = logWithSteps(4);
		addFold(log, "f1", record("r-a1", "r-a2"));
		addFold(log, "f2", record("u1", "r-a2"));
		addFold(log, "f3", record("a1", "a2"));
		expect(activeFolds(branchOf(log))).toEqual([]);
	});

	it("drops folds recorded before the newest compaction", () => {
		const log = logWithSteps(3);
		addFold(log, "f1", record("a1", "r-a1"));
		addCompaction(log, "c1", "a2", "compacted");
		addStep(log, "a4", "after");
		expect(activeFolds(branchOf(log))).toEqual([]);
	});

	it("sees only the folds and unfolds of the selected branch's ancestors", () => {
		const log = logWithSteps(3);
		addFold(log, "f1", record("a1", "r-a1"));
		addUnfold(log, "x1", "f1");
		moveLeaf(log, "f1");
		addStep(log, "a4", "other branch");
		expect(activeFolds(branchOf(log)).map((fold) => fold.id)).toEqual(["f1"]);
		moveLeaf(log, "r-a3");
		expect(activeFolds(branchOf(log))).toEqual([]);
	});
});
