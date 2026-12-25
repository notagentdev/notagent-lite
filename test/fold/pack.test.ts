import { describe, expect, it } from "vitest";
import { analyzeFolds, contextTokensSinceUsage, outputsToPack, pinFoldFrontier } from "../../src/fold/index.ts";
import {
	addContextEdit,
	addMessage,
	addStep,
	assistant,
	branchOf,
	createLog,
	type Log,
	project,
	user,
} from "./fixtures.ts";
import { ADAPTERS, buildPayload } from "./payload.ts";

const LARGE = `first line\n${"x".repeat(50)}\n`.concat("middle line\n".repeat(1500), "last line");

function session(...results: string[]): Log {
	const log = createLog();
	addMessage(log, "u1", user("go"));
	results.forEach((result, index) => {
		addStep(log, `a${index + 1}`, result);
	});
	return log;
}

function due(log: Log): string[] {
	return outputsToPack(analyzeFolds(branchOf(log))).map(({ entryId }) => entryId);
}

describe("packing large results", () => {
	it("packs a large result once two requests carried it in full", () => {
		expect(due(session(LARGE, "small"))).toEqual([]);
		const log = session(LARGE, "small", "small");
		const [packed, ...others] = outputsToPack(analyzeFolds(branchOf(log)));
		expect(others).toEqual([]);
		expect(packed?.text).toMatch(/^\[Packed \w+ result: \d+ characters, start and end below\./);
		expect(packed?.text).toContain(`entry_id "${packed?.entryId}"`);
		expect(packed?.text).toContain("first line\n");
		expect(packed?.text.endsWith("last line")).toBe(true);
		expect(packed?.text.length).toBeLessThan(1300);
	});

	it("waits until the saving is twice what follows without the prompt cache", () => {
		const between = "y".repeat(8000);
		expect(due(session(LARGE, between, between, "small"))).toEqual([]);
		const log = session(LARGE, between, between, "small", LARGE, "small", "small");
		// The first one would re-send everything between; the later one pays off alone.
		expect(due(log)).toHaveLength(1);
		expect(due(log)).not.toContain(due(session(LARGE, "small", "small"))[0]);
	});

	it("leaves small results, reminders and packed results alone", () => {
		expect(due(session("x".repeat(8000), "small", "small"))).toEqual([]);
		expect(due(session(`${LARGE}<system_reminder>keep</system_reminder>`, "small", "small"))).toEqual([]);
		const log = session(LARGE, "small", "small");
		for (const { entryId, text } of outputsToPack(analyzeFolds(branchOf(log))))
			addContextEdit(log, "e1", entryId, text);
		expect(due(log)).toEqual([]);
	});

	it("subtracts what packing removed from the usage reported before it", () => {
		const log = session(LARGE, "small");
		addMessage(log, "now", assistant("now", []));
		const usage = {
			input: 9000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 9000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		expect(contextTokensSinceUsage(branchOf(log), "now", usage)).toBe(9000);
		const before = analyzeFolds(branchOf(log)).contextFrom(0);
		for (const { entryId, text } of outputsToPack(analyzeFolds(branchOf(log))))
			addContextEdit(log, "e1", entryId, text);
		const saved = before - analyzeFolds(branchOf(log)).contextFrom(0);
		expect(saved).toBeGreaterThan(3000);
		expect(contextTokensSinceUsage(branchOf(log), "now", usage)).toBe(9000 - saved);
	});

	it("pins a cache breakpoint on the last packed result", async () => {
		const adapter = ADAPTERS.find(({ api }) => api === "anthropic-messages");
		if (!adapter) throw new Error("no Anthropic adapter");
		const log = session(LARGE, "small", "small");
		for (const { entryId, text } of outputsToPack(analyzeFolds(branchOf(log))))
			addContextEdit(log, "e1", entryId, text);
		const payload = await buildPayload(adapter, project(log), "short");
		const pinned = JSON.stringify(pinFoldFrontier(payload, "anthropic-messages"));
		const count = (value: string) => value.match(/"cache_control"/g)?.length ?? 0;
		expect(count(pinned)).toBe(count(JSON.stringify(payload)) + 1);
	});
});
