import { describe, expect, it } from "vitest";
import { foldableSteps, planFold, planUnfold } from "../../src/fold/index.ts";
import { foldMessageTokenBound } from "../../src/fold/message.ts";
import { estimateTokens } from "../../src/session/index.ts";
import {
	addCompaction,
	addContextEdit,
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

const BIG = "x".repeat(4000);

const RETRY = 'Use context_fold with action "fold" and this summary, omitting "from" and "to".';
const WAIT = "Nothing can be folded yet. Continue with the task until a context reminder arrives.";

/**
 * u1, then steps a1..a<n> whose results have the given lengths in characters (large by default), then a
 * small newest step `now`.
 */
function logWithSteps(count: number, lengths: number[] = []): Log {
	const log = createLog();
	addMessage(log, "u1", user("find the bug"));
	for (let index = 1; index <= count; index++) addStep(log, `a${index}`, "x".repeat(lengths[index - 1] ?? BIG.length));
	addStep(log, "now", "in flight");
	return log;
}

function fold(log: Log, from: string, to: string, summary = "summary") {
	return planFold(branchOf(log), { from, to, summary });
}

function accept(log: Log, id: string, from: string, to: string, summary = "summary"): void {
	const result = fold(log, from, to, summary);
	if (!result.ok) throw new Error(result.error);
	addFold(log, id, result.plan.data);
}

function errorOf(result: { ok: true } | { ok: false; error: string }): string {
	return result.ok ? "accepted" : result.error;
}

describe("planning a fold", () => {
	it("returns the record for a fold that starts at the oldest unfolded step", () => {
		const log = logWithSteps(3);
		addMessage(log, "u2", user("kept"));
		const branch = branchOf(log);
		const result = planFold(branch, { from: "a1", to: "a2", summary: "  what happened  " });
		const tokens = messageTokens(branch.slice(1, 5));
		expect(result).toEqual({
			ok: true,
			plan: {
				customType: "context_fold",
				data: {
					firstEntryId: "a1",
					lastEntryId: "r-a2",
					summary: "what happened",
					steps: 2,
					foldedTokens: tokens,
					index: expect.stringMatching(/\n- r-a1 grep term-a1 ~1000\n- r-a2 grep term-a2 ~1000$/),
				},
				extendsFoldId: undefined,
				rewrittenTokens: expect.any(Number),
			},
		});
	});

	it("defaults each omitted bound independently and keeps an explicit end", () => {
		const log = logWithSteps(3);
		const branch = branchOf(log);
		expect(planFold(branch, { summary: "summary" })).toEqual(fold(log, "a1", "a3"));
		expect(planFold(branch, { from: "a1", summary: "summary" })).toEqual(fold(log, "a1", "a3"));
		expect(planFold(branch, { to: "a2", summary: "summary" })).toEqual(fold(log, "a1", "a2"));
	});

	it("counts the user messages inside the range in the folded tokens and in what is rewritten", () => {
		const log = createLog();
		addMessage(log, "u1", user("start"));
		addStep(log, "a1", BIG);
		addMessage(log, "u2", user("inside"));
		addStep(log, "a2", BIG);
		addStep(log, "now", "in flight");
		const branch = branchOf(log);
		const result = planFold(branch, { from: "a1", to: "a2", summary: "s" });
		if (!result.ok) throw new Error(result.error);
		const inRange = messageTokens(branch.slice(1, 6));
		const tail = messageTokens(branch.slice(6));
		expect(result.plan.data.foldedTokens).toBe(inRange);
		expect(result.plan.rewrittenTokens).toBe(estimateTokens(user("inside")) + tail);
	});

	it("asks for a summary when it is blank and finished work exists, and says to wait when none does", () => {
		const empty = "summary must not be empty: it is all that remains of the folded steps.";
		expect(errorOf(fold(logWithSteps(2), "a1", "a2", " \n "))).toBe(
			`${empty} Call context_fold again with action "fold" and a summary.`,
		);
		expect(errorOf(planFold(branchOf(logWithSteps(0)), { summary: "" }))).toBe(`${empty} ${WAIT}`);
	});

	it("rejects the newest step and unknown ids", () => {
		const log = logWithSteps(2);
		const unknown = (id: string) => `${id} is not a finished unfolded step or an active fold. ${RETRY}`;
		expect(errorOf(fold(log, "a1", "now"))).toBe(unknown("now"));
		expect(errorOf(fold(log, "nope", "a2"))).toBe(unknown("nope"));
		expect(errorOf(fold(log, "r-a1", "a2"))).toBe(unknown("r-a1"));
	});

	it("rejects ids before the compaction boundary", () => {
		const log = logWithSteps(2);
		addCompaction(log, "c1", "a2", "compacted");
		addStep(log, "a3", BIG);
		addStep(log, "later", "in flight");
		expect(errorOf(fold(log, "a2", "a3"))).toBe(`a2 is not a finished unfolded step or an active fold. ${RETRY}`);
	});

	it("names the fold a stale step id now belongs to", () => {
		const log = logWithSteps(4, [4000, 4000, 40, 40]);
		accept(log, "f1", "a1", "a2");
		expect(errorOf(fold(log, "a1", "a3"))).toBe(`a1 is already folded into f1. ${WAIT}`);
		expect(errorOf(fold(log, "a3", "a2"))).toBe(`a2 is already folded into f1. ${WAIT}`);
	});

	it("rejects a reversed range", () => {
		expect(errorOf(fold(logWithSteps(3), "a2", "a1"))).toBe(`a2 comes after a1. ${RETRY}`);
	});

	it("reports that nothing is foldable when only a fold remains to name", () => {
		const log = logWithSteps(2);
		accept(log, "f1", "a1", "a2");
		expect(errorOf(fold(log, "f1", "f1"))).toBe(`no finished steps to fold yet. ${WAIT}`);
	});

	it("insists on the oldest unfolded step and verifies the default before offering it", () => {
		const log = logWithSteps(5);
		expect(errorOf(fold(log, "a2", "a3"))).toBe(`folds go in order: start at a1, the oldest unfolded step. ${RETRY}`);
		accept(log, "f1", "a1", "a3");
		expect(errorOf(fold(log, "a5", "a5"))).toBe(`folds go in order: start at a4, the oldest unfolded step. ${RETRY}`);
	});

	it("rejects a range that would separate a tool call from its result", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addMessage(log, "a1", assistant("call", [{ id: "c1" }]));
		addMessage(log, "u2", user("steering arrives before the result"));
		addMessage(log, "r1", toolResult("c1", BIG));
		addStep(log, "a2", BIG);
		addStep(log, "a3", BIG);
		addStep(log, "now", "in flight");
		expect(errorOf(fold(log, "a1", "a1"))).toBe(`the range separates tool call c1 from its result. ${RETRY}`);
	});

	it("rejects a fold whose unfolded tail outweighs what it folds and recommends the verified default", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "x".repeat(400));
		addStep(log, "a2", "x".repeat(400));
		addStep(log, "a3", "x".repeat(400));
		addStep(log, "now", "in flight");
		const branch = branchOf(log);
		const [a1, a2, a3] = foldableSteps(branch);
		const now = messageTokens(branch.slice(-2));
		const removed = a1?.tokens ?? 0;
		const summary = foldMessageTokenBound({
			firstEntryId: "a1",
			lastEntryId: "r-a1",
			summary: "summary",
			steps: 1,
			foldedTokens: removed,
		});
		const tail = (a2?.tokens ?? 0) + (a3?.tokens ?? 0) + now;
		expect(errorOf(fold(log, "a1", "a1"))).toBe(
			`the fold saves about ${removed - summary} tokens (it removes about ${removed}, its summary adds about ${summary}) but leaves about ${tail} tokens after a1, and everything after a fold is re-sent without the prompt cache. ${RETRY}`,
		);
		expect(fold(log, "a1", "a2").ok).toBe(true);
	});

	it("recommends omitting the bounds when the newest step is necessary", () => {
		const log = logWithSteps(2, [4000, 4000]);
		expect(errorOf(fold(log, "a1", "a1"))).toMatch(/omitting "from" and "to"\.$/);
		expect(fold(log, "a1", "a2").ok).toBe(true);
	});

	it("rejects a fold that no finished step can make worthwhile yet", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "small");
		addStep(log, "now", BIG);
		const result = fold(log, "a1", "a1");
		expect(errorOf(result)).toMatch(
			/^the fold would not shrink the context: it removes about \d+ tokens but its summary adds about \d+; the context after a fold is re-sent without the prompt cache\. Nothing can be folded yet\. Continue with the task until a context reminder arrives\.$/,
		);
	});

	it("accepts an extension from the preceding fold and reports what it rewrites", () => {
		const log = logWithSteps(4, [4000, 4000, 4000, 40]);
		accept(log, "f1", "a1", "a2");
		const result = fold(log, "f1", "a3", "bigger");
		if (!result.ok) throw new Error(result.error);
		expect(result.plan.extendsFoldId).toBe("f1");
		expect(result.plan.data).toMatchObject({ firstEntryId: "a1", lastEntryId: "r-a3", steps: 3 });
		// Everything after a3: step a4, the fold record, the newest step.
		const branch = branchOf(log);
		const tail = messageTokens(branch.slice(7));
		expect(result.plan.rewrittenTokens).toBe(tail);
	});

	it("rejects rewriting the preceding fold alone, which saves nothing", () => {
		const log = logWithSteps(5);
		accept(log, "f1", "a1", "a3");
		expect(errorOf(fold(log, "f1", "f1", "rewritten"))).toMatch(/^the fold would not shrink the context: /);
	});

	it("accepts a range that contains whole folds and counts their steps", () => {
		const log = logWithSteps(6, [16000, 16000, 4000, 4000, 40, 40]);
		accept(log, "f1", "a1", "a2");
		accept(log, "f2", "a3", "a4");
		addUnfold(log, "x1", "f1");
		const result = fold(log, "a1", "a5");
		expect(result.ok && result.plan.data).toMatchObject({ firstEntryId: "a1", lastEntryId: "r-a5", steps: 5 });
	});
});

describe("the cache guard", () => {
	it("a large preserved user message cannot subsidize an oversized fold", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "short");
		addMessage(log, "u2", user("y".repeat(20_000)));
		addStep(log, "a2", "short");
		addStep(log, "now", "in flight");
		const result = fold(log, "a1", "a2", "z".repeat(8000));
		expect(errorOf(result)).toMatch(
			/^the fold would not shrink the context: it removes about \d+ tokens but its summary adds about \d+;/,
		);
	});

	it("credits an inner fold at its summary size, not at the size of what it folded", () => {
		const log = logWithSteps(4, [4000, 4000, 400, 1000]);
		accept(log, "f1", "a1", "a2");
		expect(errorOf(fold(log, "f1", "a3", "wider"))).toMatch(
			/^the fold saves about \d+ tokens .* but leaves about \d+ tokens after a3/,
		);
	});

	it("does not offer or credit a step omitted by a context edit", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addMessage(log, "a1", assistant(`thinking aloud ${BIG}`));
		addStep(log, "a2", BIG);
		addStep(log, "a3", BIG);
		addContextEdit(log, "e1", "a1", null);
		addContextEdit(log, "e2", "r-a2", "short");
		addStep(log, "now", "in flight");
		const branch = branchOf(log);
		const steps = foldableSteps(branch);
		expect(steps.map((step) => step.id)).toEqual(["a2", "a3"]);
		const a2 = branch.find((entry) => entry.id === "a2");
		const a2Tokens = a2?.type === "message" ? estimateTokens(a2.message) : 0;
		expect(steps[0]?.tokens).toBe(a2Tokens + estimateTokens(toolResult("call-a2", "short")));
		expect(errorOf(fold(log, "a1", "a3"))).toBe(`a1 is not a finished unfolded step or an active fold. ${RETRY}`);
	});
});

describe("planning an unfold", () => {
	it("rejects a fold that is not in force and names the folds that are", () => {
		expect(errorOf(planUnfold(branchOf(logWithSteps(2)), "f9"))).toBe(
			"f9 is not a fold in force. No fold is in force.",
		);
		const log = logWithSteps(3);
		accept(log, "f1", "a1", "a2");
		expect(errorOf(planUnfold(branchOf(log), "f9"))).toBe("f9 is not a fold in force. The folds in force are f1.");
	});

	it("returns the record and the tokens re-sent from the fold's start", () => {
		const log = logWithSteps(3);
		accept(log, "f1", "a1", "a2");
		const branch = branchOf(log);
		const restored = messageTokens(branch.slice(1));
		expect(planUnfold(branch, "f1")).toEqual({
			ok: true,
			plan: { customType: "context_unfold", data: { foldId: "f1" }, rewrittenTokens: restored },
		});
	});
});
