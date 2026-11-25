import { describe, expect, it } from "vitest";
import { pinFoldFrontier, planFold } from "../../src/fold/index.ts";
import {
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
import { ADAPTERS, type Adapter, buildPayload, conversation, type Payload } from "./payload.ts";

function adapter(api: string): Adapter {
	const found = ADAPTERS.find((candidate) => candidate.api === api);
	if (found === undefined) throw new Error(`no adapter for ${api}`);
	return found;
}

const anthropic = adapter("anthropic-messages");

function recordFold(log: Log, foldId: string, from: string, to: string): void {
	const result = planFold(branchOf(log), { from, to, summary: `summary of ${foldId}` });
	if (!result.ok) throw new Error(result.error);
	addFold(log, foldId, result.plan.data);
}

/** u1, large steps a1..a4, a small a5, then the fold call `now` with its result. */
function foldedOnce(): Log {
	const log = createLog();
	addMessage(log, "u1", user("task"));
	for (const id of ["a1", "a2"]) addStep(log, id, "x".repeat(8000));
	for (const id of ["a3", "a4"]) addStep(log, id, "x".repeat(2000));
	addStep(log, "a5", "small");
	addMessage(log, "now", assistant("now", [{ id: "call-now", name: "context_fold" }]));
	recordFold(log, "f1", "a1", "a2");
	addMessage(log, "r-now", toolResult("call-now", "folded", "context_fold"));
	return log;
}

function pinned(payload: Payload): Payload {
	const result = pinFoldFrontier(payload, "anthropic-messages");
	if (typeof result !== "object" || result === null || Array.isArray(result)) throw new Error("not a payload");
	return { ...result };
}

function markers(value: unknown): number {
	return (JSON.stringify(value).match(/"cache_control"/g) ?? []).length;
}

function withoutMarkers(item: string): string {
	return JSON.stringify(JSON.parse(item, (key, value) => (key === "cache_control" ? undefined : value)));
}

describe("pinning the fold frontier", () => {
	it("puts a breakpoint with the payload's own lifetime on the newest fold summary", async () => {
		const log = foldedOnce();
		addMessage(log, "now2", assistant("now2", [{ id: "call-now2", name: "context_fold" }]));
		recordFold(log, "f2", "a3", "a4");
		addMessage(log, "r-now2", toolResult("call-now2", "folded", "context_fold"));
		const payload = await buildPayload(anthropic, project(log), "long");
		const items = conversation(anthropic, pinned(payload));
		const newest = items.findIndex((item) => item.includes("[Folded context f2:"));
		const older = items.findIndex((item) => item.includes("[Folded context f1:"));
		const lastMarker = (items.at(-1) ?? "").match(/"cache_control":(\{[^}]*\})/)?.[1] ?? "no marker";
		expect(lastMarker).toContain('"ttl":"1h"');
		expect(items[newest]).toContain(`"cache_control":${lastMarker}`);
		expect(items[older]).not.toContain("cache_control");
		expect(markers(pinned(payload))).toBe(markers(payload) + 1);
		expect(markers(pinned(payload))).toBeLessThanOrEqual(4);
	});

	it("never adds a fifth breakpoint and never pins twice", async () => {
		const payload = await buildPayload(anthropic, project(foldedOnce()));
		const once = pinned(payload);
		expect(markers(once)).toBe(4);
		expect(pinFoldFrontier(once, "anthropic-messages")).toBe(once);
		const serialized = JSON.stringify(payload);
		expect(serialized).toContain('"content":"task"');
		const full: unknown = JSON.parse(
			serialized.replace(
				'"content":"task"',
				'"content":[{"type":"text","text":"task","cache_control":{"type":"ephemeral"}}]',
			),
		);
		expect(markers(full)).toBe(4);
		expect(pinFoldFrontier(full, "anthropic-messages")).toBe(full);
	});

	it("adds nothing with caching disabled, without a summary, for other APIs or for unexpected shapes", async () => {
		const disabled = await buildPayload(anthropic, project(foldedOnce()), "none");
		expect(pinFoldFrontier(disabled, "anthropic-messages")).toBe(disabled);
		const unfolded = createLog();
		addMessage(unfolded, "u1", user("task"));
		addStep(unfolded, "a1", "result");
		const plain = await buildPayload(anthropic, project(unfolded));
		expect(pinFoldFrontier(plain, "anthropic-messages")).toBe(plain);
		for (const api of ["openai-completions", "openai-responses"]) {
			const other = await buildPayload(adapter(api), project(foldedOnce()));
			expect(pinFoldFrontier(other, api)).toBe(other);
		}
		for (const odd of [null, "text", 3, [], { messages: "x" }, { messages: [null, { content: 7 }] }]) {
			expect(pinFoldFrontier(odd, "anthropic-messages")).toBe(odd);
		}
	});

	it("keeps the pinned prefix through summary k byte-identical into the request after fold k+1", async () => {
		const log = foldedOnce();
		addMessage(log, "now2", assistant("now2", [{ id: "call-now2", name: "context_fold" }]));
		const before = conversation(anthropic, pinned(await buildPayload(anthropic, project(log))));
		recordFold(log, "f2", "a3", "a4");
		addMessage(log, "r-now2", toolResult("call-now2", "folded", "context_fold"));
		const after = conversation(anthropic, pinned(await buildPayload(anthropic, project(log))));

		const summary = before.findIndex((item) => item.includes("[Folded context f1:"));
		expect(summary).toBeGreaterThan(0);
		expect(before[summary]).toContain("cache_control");
		// A breakpoint is not part of the cached content; the content up to and including it must not change.
		expect(after.slice(0, summary + 1).map(withoutMarkers)).toEqual(before.slice(0, summary + 1).map(withoutMarkers));
		expect(after.slice(0, summary)).toEqual(before.slice(0, summary));
		expect(after[summary + 1]).toContain("[Folded context f2:");
	});
});
