import { describe, expect, it } from "vitest";
import { FOLD_SEARCH_LIMIT, searchFolds } from "../../src/fold/index.ts";
import { addFold, addMessage, addStep, addUnfold, branchOf, createLog, type Log, user } from "./fixtures.ts";

function record(firstEntryId: string, lastEntryId: string) {
	return { firstEntryId, lastEntryId, summary: "summary", steps: 1, foldedTokens: 1 };
}

function foldedLog(resultText: string): Log {
	const log = createLog();
	addMessage(log, "u1", user("go"));
	addStep(log, "a1", resultText);
	addStep(log, "a2", "visible needle outside the fold");
	addFold(log, "f1", record("a1", "r-a1"));
	return log;
}

describe("searching folds", () => {
	it("finds text inside folds only, case-insensitively, with the fold and entry it lives in", () => {
		const log = foldedLog("the Needle is here");
		expect(searchFolds(branchOf(log), "  needle ")).toEqual([
			{ foldId: "f1", entryId: "r-a1", snippet: "toolResult grep text the Needle is here" },
		]);
	});

	it("searches tool arguments and names but not ids, timestamps or tool call ids", () => {
		const log = foldedLog("plain");
		const branch = branchOf(log);
		expect(searchFolds(branch, "call-a1")).toEqual([
			// The tool call's arguments carry the pattern "call-a1"; its id and the result's toolCallId do not count.
			{ foldId: "f1", entryId: "a1", snippet: expect.stringContaining("call-a1") },
		]);
		expect(searchFolds(branch, "r-a1")).toEqual([]);
		expect(searchFolds(branch, "2026-01-01")).toEqual([]);
	});

	it("reports every non-overlapping occurrence, including several in one entry", () => {
		const log = foldedLog("aaaa");
		expect(searchFolds(branchOf(log), "aa").filter((hit) => hit.entryId === "r-a1")).toHaveLength(2);
	});

	it("returns at most twenty matches", () => {
		const log = foldedLog("hit ".repeat(50));
		expect(searchFolds(branchOf(log), "hit")).toHaveLength(FOLD_SEARCH_LIMIT);
	});

	it("keeps about 80 characters on each side and collapses whitespace", () => {
		const text = `${"a".repeat(100)}\n\n  NEEDLE\t${"b".repeat(100)}`;
		const log = foldedLog(text);
		const [hit] = searchFolds(branchOf(log), "needle");
		expect(hit?.snippet).toBe(`${"a".repeat(76)} NEEDLE ${"b".repeat(79)}`);
	});

	it("cuts snippets from the original text even when lower-casing changes lengths", () => {
		// "İ" lower-cases to two code units; offsets taken from the lower-cased text would drift.
		const text = `${"İ".repeat(60)}${"x".repeat(30)}TARGET${"y".repeat(100)}`;
		const log = foldedLog(text);
		const [hit] = searchFolds(branchOf(log), "target");
		expect(hit?.snippet).toBe(`${"İ".repeat(50)}${"x".repeat(30)}TARGET${"y".repeat(80)}`);
	});

	it("does not split a surrogate pair at a snippet edge", () => {
		// The window's left edge falls on the second half of an emoji; the cut moves to its first half.
		const text = `${"😀".repeat(50)}qfind${"z".repeat(10)}`;
		const log = foldedLog(text);
		const [hit] = searchFolds(branchOf(log), "find");
		expect(hit?.snippet).toBe(`${"😀".repeat(40)}qfind${"z".repeat(10)}`);
	});

	it("finds nothing for a blank query, outside folds, or in unfolded folds", () => {
		const log = foldedLog("needle");
		expect(searchFolds(branchOf(log), "   ")).toEqual([]);
		expect(searchFolds(branchOf(log), "visible")).toEqual([]);
		addUnfold(log, "x1", "f1");
		expect(searchFolds(branchOf(log), "needle")).toEqual([]);
	});

	it("searches user messages kept inside a fold", () => {
		const log = createLog();
		addMessage(log, "u1", user("go"));
		addStep(log, "a1", "r");
		addMessage(log, "u2", user("remember the password"));
		addStep(log, "a2", "r");
		addStep(log, "a3", "next");
		addFold(log, "f1", record("a1", "r-a2"));
		expect(searchFolds(branchOf(log), "password").map((hit) => hit.entryId)).toEqual(["u2"]);
	});
});
