import { describe, expect, it } from "vitest";
import { analyzeFolds, planFold } from "../../src/fold/index.ts";
import { foldMessageText } from "../../src/fold/message.ts";
import { resultIndex } from "../../src/fold/result-index.ts";
import {
	addContextEdit,
	addFold,
	addMessage,
	addStep,
	assistant,
	branchOf,
	createLog,
	type Log,
	project,
	toolResult,
	user,
} from "./fixtures.ts";

const BIG = "x".repeat(4000);

function index(log: Log): string[] | undefined {
	const analysis = analyzeFolds(branchOf(log));
	return resultIndex(analysis, { start: 0, end: analysis.branch.length - 1 })?.split("\n");
}

describe("the list of folded results", () => {
	it("names each large result with its id, tool, arguments, size and failure", () => {
		const log = createLog();
		addMessage(
			log,
			"a1",
			assistant("look", [
				{ id: "c1", name: "read", arguments: { path: "src/a.ts" } },
				{ id: "c2", name: "bash", arguments: { command: `npm  test\n${"y".repeat(200)}` } },
				{ id: "c3", name: "ls", arguments: { path: "src" } },
				{ id: "c4", name: "context_fold", arguments: { action: "status" } },
			]),
		);
		addMessage(log, "r1", toolResult("c1", BIG, "read"));
		addMessage(log, "r2", { ...toolResult("c2", BIG, "bash"), isError: true });
		addMessage(log, "r3", toolResult("c3", "small", "ls"));
		addMessage(log, "r4", toolResult("c4", BIG, "context_fold"));
		expect(index(log)).toEqual([
			'Folded results (id, tool, arguments, ~tokens). context_fold with action "read" and entry_id returns one:',
			"- r1 read src/a.ts ~1000",
			`- r2 bash npm test ${"y".repeat(70)}… ~1000 error`,
			'1 more, smaller result(s) are not listed; action "search" finds them.',
		]);
	});

	it("keeps the forty largest results in their order", () => {
		const log = createLog();
		for (let step = 0; step < 45; step++) addStep(log, `a${step}`, "x".repeat(step < 5 ? 1000 : 2000));
		const lines = index(log) ?? [];
		expect(lines).toHaveLength(42);
		expect(lines[1]).toMatch(/^- r-a5 /);
		expect(lines[40]).toMatch(/^- r-a44 /);
		expect(lines[41]).toMatch(/^5 more, /);
	});

	it("lists nothing when every result is small, and never a result a context edit removed", () => {
		const log = createLog();
		addStep(log, "a1", "small");
		expect(index(log)).toBeUndefined();
		addStep(log, "a2", BIG);
		addContextEdit(log, "hide", "r-a2", null);
		expect(index(log)).toBeUndefined();
	});

	it("is stored with the fold and follows the summary; a record without it keeps its old bytes", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", BIG);
		addStep(log, "now", "in flight");
		const planned = planFold(branchOf(log), { summary: "what happened" });
		if (!planned.ok) throw new Error(planned.error);
		const { index: stored, ...old } = planned.plan.data;
		expect(stored).toContain("- r-a1 grep term-a1 ~1000");
		addFold(log, "f1", planned.plan.data);
		const text = JSON.stringify(project(log));
		expect(text).toContain(JSON.stringify(`what happened\n\n${stored}`).slice(1, -1));
		expect(foldMessageText("f1", old)).toMatch(/action "search" looks inside it\.\]\n\nwhat happened$/);
	});
});
