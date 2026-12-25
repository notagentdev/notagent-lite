import { describe, expect, it } from "vitest";
import { automaticFold, foldableSteps, planFold, reminder } from "../../src/fold/index.ts";
import {
	addFold,
	addMessage,
	addReminder,
	addStep,
	addUnfold,
	assistant,
	branchOf,
	createLog,
	type Log,
	project,
	toolResult,
	user,
} from "./fixtures.ts";

/** A window of 4000 tokens: reminders every 1000 tokens, 200 tokens stay verbatim after an automatic fold. */
const WINDOW = 4000;
const RESULT = "x".repeat(4000);

function plan(log: Log) {
	return automaticFold(branchOf(log), 100_000, WINDOW);
}

function remind(log: Log, id: string): void {
	const text = reminder(branchOf(log), 100_000, WINDOW);
	if (text === undefined) throw new Error("no reminder due");
	addReminder(log, id, text);
}

/** Two large steps, a reminder, then enough further work for a second one. */
function unanswered(): Log {
	const log = createLog();
	addMessage(log, "u1", user("go"));
	addStep(log, "a1", RESULT);
	addStep(log, "a2", RESULT);
	remind(log, "n1");
	addStep(log, "a3", RESULT);
	addStep(log, "a4", "x".repeat(1200));
	addStep(log, "now", "in flight");
	return log;
}

describe("automatic folding", () => {
	it("folds where a second reminder would be due and keeps the newest work", () => {
		const log = unanswered();
		const planned = plan(log);
		expect(planned?.data).toMatchObject({ firstEntryId: "a1", lastEntryId: "r-a3", steps: 3, automatic: true });
		expect(planned?.data.index).toContain("- r-a3 grep term-a3 ~1000");
		if (!planned) throw new Error("no fold");
		addFold(log, "f1", planned.data);
		expect(foldableSteps(branchOf(log)).map(({ id }) => id)).toEqual(["a4"]);
		const context = JSON.stringify(project(log));
		expect(context).not.toContain("[Context reminder:");
		expect(context).toContain("Folded automatically because the context reminder went unanswered.");
		expect(plan(log)).toBeUndefined();
	});

	it("waits while no reminder stands or the work has not grown again", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		for (const id of ["a1", "a2", "a3"]) addStep(log, id, RESULT);
		addStep(log, "a4", "small");
		expect(plan(log)).toBeUndefined();
		remind(log, "n1");
		addStep(log, "a5", "small");
		expect(plan(log)).toBeUndefined();
	});

	it("reminds again after an unfold instead of folding the restored steps", () => {
		const log = unanswered();
		const planned = planFold(branchOf(log), { summary: "s" });
		if (!planned.ok) throw new Error(planned.error);
		addFold(log, "f1", planned.plan.data);
		addUnfold(log, "x1", "f1");
		addStep(log, "a5", RESULT);
		addStep(log, "a6", RESULT);
		expect(plan(log)).toBeUndefined();
		expect(reminder(branchOf(log), 100_000, WINDOW)).toBeDefined();
	});

	it("takes a reminder right after the last folded step along", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "x".repeat(8000));
		addStep(log, "a2", RESULT);
		remind(log, "n1");
		addStep(log, "a3", RESULT);
		addStep(log, "now", "in flight");
		expect(plan(log)?.data).toMatchObject({ lastEntryId: "n1", steps: 2 });
	});

	it("keeps the model's words and the files it changed, and leaves out failed changes", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addMessage(
			log,
			"a1",
			assistant("The cause is the missing lock.", [
				{ id: "c1", name: "edit", arguments: { path: "src/lock.ts" } },
				{ id: "c2", name: "write", arguments: { path: "src/failed.ts" } },
				{ id: "c3", name: "codemode", arguments: { code: "script" } },
			]),
		);
		addMessage(log, "r1", toolResult("c1", "done", "edit"));
		addMessage(log, "r2", { ...toolResult("c2", "denied", "write"), isError: true });
		addMessage(log, "r3", {
			...toolResult("c3", RESULT, "codemode"),
			nestedCalls: {
				complete: true,
				calls: [
					{ id: "n1", name: "write", arguments: { path: "src/nested.ts" }, status: "ok" },
					{ id: "n2", name: "write", arguments: { path: "src/nested-failed.ts" }, status: "error" },
				],
			},
		});
		addStep(log, "a2", RESULT);
		remind(log, "n1");
		addStep(log, "a3", RESULT);
		addStep(log, "now", "in flight");
		expect(plan(log)?.data.summary).toBe(
			[
				"Folded automatically because the context reminder went unanswered. No summary was written.",
				"What you wrote during these steps, oldest first:\n- The cause is the missing lock.\n- step a2",
				"Files changed with edit or write: src/lock.ts, src/nested.ts",
			].join("\n\n"),
		);
	});

	it("limits the notes to the newest and counts the rest", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		for (let step = 0; step < 40; step++) addMessage(log, `t${step}`, assistant(`note ${step} ${"w".repeat(600)}`, []));
		addStep(log, "a1", RESULT.repeat(8));
		remind(log, "n1");
		addStep(log, "a2", RESULT);
		addStep(log, "now", "in flight");
		const summary = plan(log)?.data.summary ?? "";
		expect(summary).toMatch(/\n\(\d+ earlier note\(s\) left out\)\n- note /);
		expect(summary).not.toContain("note 0 ");
		expect(summary).toContain("note 39 ");
		expect(summary.length).toBeLessThan(12_500);
	});

	it("carries the summary of a later fold when an unfolded older range is folded again", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		for (const id of ["a1", "a2"]) addStep(log, id, RESULT);
		addStep(log, "a3", "small");
		const fold = (id: string, to: string, summary: string) => {
			const planned = planFold(branchOf(log), { to, summary });
			if (!planned.ok) throw new Error(planned.error);
			addFold(log, id, planned.plan.data);
		};
		fold("f1", "a2", "first findings");
		addStep(log, "a4", RESULT);
		addStep(log, "a5", "small");
		fold("f2", "a4", "second findings");
		addUnfold(log, "x1", "f1");
		addStep(log, "a6", RESULT);
		addStep(log, "a7", RESULT);
		remind(log, "n1");
		addStep(log, "a8", RESULT);
		addStep(log, "now", "in flight");
		const planned = plan(log);
		expect(planned?.data.firstEntryId).toBe("a1");
		expect(planned?.data.summary).toContain("second findings");
		expect(planned?.data.summary).not.toContain("step a3");
		expect(planned?.data.summary).toContain("- step a1");
	});
});
