import { describe, expect, it } from "vitest";
import { analyzeFolds, FoldAnalysis, foldReplacements, foldStatus, planFold, reminder } from "../../src/fold/index.ts";
import type { SessionEntry } from "../../src/session/types.ts";
import {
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

const BIG = "x".repeat(4000);

function snapshot(analysis: FoldAnalysis) {
	const last = analysis.branch.length - 1;
	return {
		folds: analysis.folds.map((fold) => [fold.id, fold.start, fold.end, fold.summaryTokens]),
		foldable: analysis.foldable.map((step) => [step.id, step.tokens]),
		mass: analysis.foldableMass,
		watermark: analysis.watermark,
		context: analysis.contextUpTo(last),
		replacements: foldReplacements(analysis),
	};
}

function accept(log: Log, analysis: FoldAnalysis, id: string, from: string, to: string): void {
	const result = planFold(analysis.update(branchOf(log)), { from, to, summary: `summary ${id}` });
	if (!result.ok) throw new Error(result.error);
	addFold(log, id, result.plan.data);
}

describe("the fold analysis", () => {
	it("owns the branch and processes each appended entry once", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		const analysis = new FoldAnalysis().update(log.entries);
		const processed = analysis.stats.entriesProcessed;

		addStep(log, "a1", BIG);
		expect(analysis.branch.map(({ id }) => id)).toEqual(["u1"]);
		expect(analysis.indexOf("a1")).toBeUndefined();
		analysis.update(log.entries);
		expect(analysis.stats.entriesProcessed).toBe(processed + 2);

		addStep(log, "a2", "more work");
		const suffix = log.entries.slice(analysis.branch.length);
		analysis.append(suffix);
		suffix.length = 0;
		expect(analysis.branch).toEqual(log.entries);
		expect(analysis.stats.entriesProcessed).toBe(processed + 4);
		expect(analysis.stats.rebuilds).toBe(1);
		expect(snapshot(analysis)).toEqual(snapshot(analyzeFolds(log.entries)));
	});

	it("ordinary appends and requests do not revisit token estimates for folded history", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		for (const id of ["a1", "a2", "a3"]) addStep(log, id, BIG);
		addStep(log, "now", "in flight");
		const analysis = new FoldAnalysis();
		accept(log, analysis, "f1", "a1", "a2");
		analysis.update(branchOf(log));
		const estimated = analysis.stats.estimates;
		expect(analysis.stats.rebuilds).toBe(1);

		addStep(log, "a4", "more work");
		addReminder(log, "n1", "reminder");
		analysis.update(branchOf(log));
		// Two messages of the new step and the reminder: nothing older is estimated again.
		expect(analysis.stats.estimates).toBe(estimated + 3);
		const afterAppend = analysis.stats.estimates;
		reminder(analysis, 100_000, 4000);
		foldReplacements(analysis);
		foldStatus(analysis, { tokens: 1, contextWindow: 0 });
		planFold(analysis, { from: "a3", to: "a3", summary: "s" });
		expect(analysis.stats.estimates).toBe(afterAppend);
		expect(analysis.stats.rebuilds).toBe(1);
	});

	it("re-estimates only the edited entry when a context edit forces a rebuild", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		for (const id of ["a1", "a2", "a3"]) addStep(log, id, BIG);
		const analysis = new FoldAnalysis().update(branchOf(log));
		const estimated = analysis.stats.estimates;
		addContextEdit(log, "e1", "r-a2", "short");
		analysis.update(branchOf(log));
		expect(analysis.stats.rebuilds).toBe(2);
		expect(analysis.stats.estimates).toBe(estimated + 1);
	});

	it("matches a fresh analysis after every kind of append, leaf move and rebuild", () => {
		const log = createLog();
		const analysis = new FoldAnalysis();
		const check = () => expect(snapshot(analysis.update(branchOf(log)))).toEqual(snapshot(analyzeFolds(branchOf(log))));
		addMessage(log, "u1", user("go"));
		check();
		const steps = [
			{ id: "a1", length: 4000 },
			{ id: "a2", length: 4000 },
			{ id: "a3", length: 2000 },
			{ id: "a4", length: 100 },
		];
		for (const { id, length } of steps) {
			addStep(log, id, "x".repeat(length));
			check();
		}
		addStep(log, "now", "in flight");
		accept(log, analysis, "f1", "a1", "a2");
		check();
		addReminder(log, "n1", "reminder");
		check();
		addStep(log, "a5", "small");
		addStep(log, "now2", "in flight");
		accept(log, analysis, "f2", "f1", "a3");
		check();
		addUnfold(log, "x1", "f2");
		check();
		addContextEdit(log, "e1", "r-a4", "short");
		check();
		moveLeaf(log, "r-a3");
		check();
		addStep(log, "b1", BIG);
		check();
	});

	it("counts system and tool-state updates inside a range as kept, like user messages", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", BIG);
		addMessage(log, "s1", { role: "system", content: "new system ".repeat(400), timestamp: 4 });
		addStep(log, "a2", BIG);
		addStep(log, "now", "in flight");
		const branch: SessionEntry[] = branchOf(log);
		const analysis = analyzeFolds(branch);
		const system = analysis.rawTokens(3, 3);
		expect(system).toBeGreaterThan(1000);
		expect(analysis.keptTokens(1, 5)).toBe(system);
		const result = planFold(analysis, { from: "a1", to: "a2", summary: "s" });
		if (!result.ok) throw new Error(result.error);
		expect(result.plan.rewrittenTokens).toBe(system + analysis.contextFrom(6));
	});
});
