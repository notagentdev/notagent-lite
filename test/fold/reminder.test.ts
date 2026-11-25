import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { foldableSteps, planFold, reminder } from "../../src/fold/index.ts";
import {
	addCompaction,
	addContextEdit,
	addFold,
	addMessage,
	addReminder,
	addStep,
	addUnfold,
	branchOf,
	createLog,
	type Log,
	moveLeaf,
	user,
} from "./fixtures.ts";

/** A window of 4000 tokens makes the growth threshold 1000 tokens. */
const WINDOW = 4000;
/** About 1000 tokens of tool output. */
const RESULT = "x".repeat(4000);

function logWithSteps(count: number): Log {
	const log = createLog();
	addMessage(log, "u1", user("go"));
	for (let index = 1; index <= count; index++) addStep(log, `a${index}`, RESULT);
	return log;
}

function due(log: Log, contextTokens = 100_000, contextWindow = WINDOW): string | undefined {
	return reminder(branchOf(log), contextTokens, contextWindow);
}

/** Appends the reminder that is due, as the runtime does. */
function remind(log: Log, id: string): void {
	const text = due(log);
	if (text === undefined) throw new Error("no reminder due");
	addReminder(log, id, text);
}

describe("fold reminders", () => {
	it("names the foldable steps, their mass and the range to fold", () => {
		const log = logWithSteps(3);
		const text = due(log);
		remind(log, "n1");
		addStep(log, "a4", "fold call");
		const branch = branchOf(log);
		const steps = foldableSteps(branch);
		const mass = steps.reduce((total, step) => total + step.tokens, 0);
		expect(text).toBe(
			`[Context reminder: 3 finished step(s), about ${mass} tokens, from "a1" through "a3". Call context_fold with action "fold" and a summary to fold all of them. Omit "from" and "to". Keep paths, exact values, decisions and their reasons, and open problems in the summary.]`,
		);
		const planned = planFold(branch, { summary: "s" });
		if (!planned.ok) throw new Error(planned.error);
		expect(planned.plan.data).toMatchObject({ firstEntryId: "a1", lastEntryId: "n1", steps: 3 });
		addFold(log, "f1", planned.plan.data);
		expect(foldableSteps(branchOf(log))).toEqual([]);
	});

	it("uses the exact notagent-lite reminder from the folding specification", async () => {
		const spec = await readFile(new URL("../../docs/spec/context-folding.md", import.meta.url), "utf8");
		const template =
			/\*\*notagent-lite difference\.\*\* Reminder template\.\r?\n\r?\n```text\r?\n([^\r\n]+)\r?\n```/.exec(spec)?.[1];
		const log = logWithSteps(3);
		const text = due(log);
		remind(log, "n1");
		addStep(log, "a4", "fold call");
		const mass = foldableSteps(branchOf(log)).reduce((total, step) => total + step.tokens, 0);
		expect(template).toBeDefined();
		expect(text).toBe(
			template
				?.replace("{count}", "3")
				.replace("{mass}", String(mass))
				.replace("{first}", "a1")
				.replace("{last}", "a3"),
		);
	});

	it("waits for a visible newest step before naming the range", () => {
		const log = logWithSteps(3);
		addContextEdit(log, "hide", "a3", null);
		expect(due(log)).toBeUndefined();
		addStep(log, "a4", "visible work");
		expect(due(log)).toContain('from "a1" through "a4"');
	});

	it("stays quiet while the context is smaller than the threshold", () => {
		const log = logWithSteps(3);
		expect(due(log, 999)).toBeUndefined();
		expect(due(log, 1000)).toBeDefined();
	});

	it("uses a quarter of the window, at most 50000 tokens, and 50000 for an unknown window", () => {
		const log = logWithSteps(3);
		expect(due(log, 100_000, 400_000)).toBeUndefined();
		expect(due(log, 100_000, 0)).toBeUndefined();
		expect(due(log, 100_000, 8000)).toBeDefined();
		expect(due(log, 100_000, 9000)).toBeUndefined();
	});

	it("needs at least one foldable step", () => {
		const log = logWithSteps(1);
		expect(due(log)).toBeUndefined();
	});

	it("does not repeat until the foldable mass has grown by the threshold since a standing reminder", () => {
		const log = logWithSteps(3);
		addStep(log, "a4", "small");
		remind(log, "n1");
		expect(due(log)).toBeUndefined();
		addStep(log, "a5", "small");
		addStep(log, "a6", RESULT);
		expect(due(log)).toBeUndefined();
		addStep(log, "a7", "small");
		expect(due(log)).toBeDefined();
	});

	it("measures growth from zero again after a fold", () => {
		const log = logWithSteps(4);
		remind(log, "n1");
		const planned = planFold(branchOf(log), { from: "a1", to: "a3", summary: "s" });
		if (!planned.ok) throw new Error(planned.error);
		addFold(log, "f1", planned.plan.data);
		expect(due(log)).toBeUndefined();
		addStep(log, "a5", RESULT);
		expect(due(log)).toBeDefined();
	});

	it("does not ask to fold again right after an unfold", () => {
		const log = logWithSteps(4);
		const planned = planFold(branchOf(log), { from: "a1", to: "a3", summary: "s" });
		if (!planned.ok) throw new Error(planned.error);
		addFold(log, "f1", planned.plan.data);
		addUnfold(log, "x1", "f1");
		expect(due(log)).toBeUndefined();
		addStep(log, "a5", RESULT);
		addStep(log, "a6", "small");
		expect(due(log)).toBeDefined();
	});

	it("an ignored fold or unfold preserves a standing reminder's watermark", () => {
		const log = logWithSteps(3);
		addStep(log, "a4", "small");
		remind(log, "n1");
		expect(due(log)).toBeUndefined();
		addFold(log, "f1", { firstEntryId: "missing", lastEntryId: "r-a1", summary: "s", steps: 1, foldedTokens: 1 });
		expect(due(log)).toBeUndefined();
		addUnfold(log, "x1", "f-unknown");
		expect(due(log)).toBeUndefined();
	});

	it("ignores reminders before the newest compaction", () => {
		const log = logWithSteps(3);
		remind(log, "n1");
		addCompaction(log, "c1", "a3", "compacted");
		addStep(log, "a4", RESULT);
		addStep(log, "a5", RESULT);
		expect(due(log)).toBeDefined();
	});

	it("recovers the watermark per branch from the branch's own entries", () => {
		const log = logWithSteps(3);
		remind(log, "n1");
		expect(due(log)).toBeUndefined();
		moveLeaf(log, "r-a3");
		expect(due(log)).toBeDefined();
	});
});
