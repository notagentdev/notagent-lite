import { describe, expect, it } from "vitest";
import { foldableSteps, foldStatus, planFold } from "../../src/fold/index.ts";
import { addFold, addMessage, addStep, branchOf, createLog, type Log, messageTokens, user } from "./fixtures.ts";

function scenario(): Log {
	const log = createLog();
	addMessage(log, "u1", user("find the bug"));
	addStep(log, "a1", "x".repeat(4000));
	addStep(log, "a2", "x".repeat(4000));
	addStep(log, "a3", "x".repeat(40));
	addStep(log, "now", "in flight");
	return log;
}

describe("fold status", () => {
	it("lists the context fill, the foldable steps, the next start and how far a fold must reach", () => {
		const log = scenario();
		const branch = branchOf(log);
		const [a1, a2, a3] = foldableSteps(branch);
		const folded = (a1?.tokens ?? 0) + (a2?.tokens ?? 0);
		const tail = (a3?.tokens ?? 0) + messageTokens(branch.slice(-2));
		expect(foldStatus(branch, { tokens: 5000, contextWindow: 200_000 })).toBe(
			[
				"Context: about 5000 of 200000 tokens (2%).",
				"Foldable steps, oldest first (3):",
				`- a1 ~${a1?.tokens} tokens: grep | step a1`,
				`- a2 ~${a2?.tokens} tokens: grep | step a2`,
				`- a3 ~${a3?.tokens} tokens: grep | step a3`,
				"The next fold starts at a1.",
				`A fold from a1 must reach at least a2: it then removes about ${folded} tokens and leaves about ${tail} after it, which are re-sent without the prompt cache, so its summary message may take at most about ${folded - tail} tokens. Up to a3, the newest finished step, it leaves about ${messageTokens(branch.slice(-2))}; prefer that: a fold that re-sends as much as it removes pays that back only after about twelve more requests, one up to the newest finished step after two or three.`,
			].join("\n"),
		);
	});

	it("shows the extension option and the folds in force with the first line of their summary", () => {
		const log = scenario();
		const planned = planFold(branchOf(log), { from: "a1", to: "a2", summary: "first line\nsecond line" });
		if (!planned.ok) throw new Error(planned.error);
		addFold(log, "f1", planned.plan.data);
		const text = foldStatus(branchOf(log), { tokens: 10, contextWindow: 0 });
		const lines = text.split("\n");
		expect(lines[0]).toBe("Context: about 10 tokens.");
		expect(lines).toContain("The next fold starts at a3, or at fold f1 to extend it.");
		expect(lines.slice(-2)).toEqual([
			"Folds in force (1):",
			`- f1 2 step(s), ~${planned.plan.data.foldedTokens} tokens folded: first line`,
		]);
	});

	it("says when no fold can be accepted yet and when nothing is foldable", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "small");
		addStep(log, "now", "x".repeat(4000));
		const branch = branchOf(log);
		const [a1] = foldableSteps(branch);
		const tail = messageTokens(branch.slice(-2));
		expect(foldStatus(branch, { tokens: 1, contextWindow: 3 }).split("\n").slice(-1)).toEqual([
			`A fold from a1 is not accepted yet: even up to a1 it would remove about ${a1?.tokens} tokens and leave about ${tail} after it, which are re-sent without the prompt cache.`,
		]);

		const empty = createLog();
		addMessage(empty, "u1", user("go"));
		addStep(empty, "now", "in flight");
		expect(foldStatus(branchOf(empty), { tokens: 7, contextWindow: 100 })).toBe(
			"Context: about 7 of 100 tokens (7%).\nNo finished steps to fold.",
		);
	});
});
