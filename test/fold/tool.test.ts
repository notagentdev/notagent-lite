import { describe, expect, it } from "vitest";
import {
	type ContextFoldHost,
	createContextFoldToolDefinition,
	FoldAnalysis,
	type FoldEntryAppend,
	foldReplacements,
} from "../../src/fold/index.ts";
import { addCustom, addMessage, addStep, branchOf, createLog, type Log, user } from "./fixtures.ts";

interface TestHost extends ContextFoldHost {
	decisions: number;
}

/** A host over an in-memory log that serializes appends like the session runtime does. */
function createHost(log: Log, write: () => Promise<void> = async () => {}): TestHost {
	const analysis = new FoldAnalysis();
	let queue: Promise<unknown> = Promise.resolve();
	let next = 1;
	const host: TestHost = {
		decisions: 0,
		analysis: () => analysis.update(branchOf(log)),
		contextFill: () => ({ tokens: 1234, contextWindow: 200_000 }),
		appendAtomically<T extends FoldEntryAppend>(decide: (current: FoldAnalysis) => T) {
			const run = queue.then(async () => {
				host.decisions++;
				const appended = decide(analysis.update(branchOf(log)));
				await write();
				const entryId = addCustom(log, `e${next++}`, appended.customType, appended.data);
				return { entryId, appended };
			});
			queue = run.catch(() => undefined);
			return run;
		},
	};
	return host;
}

const BIG = "x".repeat(4000);

function scenario(): Log {
	const log = createLog();
	addMessage(log, "u1", user("find the bug"));
	addStep(log, "a1", `${BIG} needle`);
	addStep(log, "a2", BIG);
	addStep(log, "a3", "x".repeat(2000));
	addStep(log, "now", "in flight");
	return log;
}

async function call(host: ContextFoldHost | undefined, params: Record<string, string>): Promise<string> {
	const tool = createContextFoldToolDefinition(host);
	const result = await tool.execute("call-1", { action: "", ...params });
	expect(result.details).toBeUndefined();
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe("the context_fold tool", () => {
	it("declares the name, label, description, prompt lines and parameters of the specification", () => {
		const tool = createContextFoldToolDefinition(undefined);
		expect(tool.name).toBe("context_fold");
		expect(tool.label).toBe("context fold");
		expect(tool.description.split("\n")[0]).toBe(
			"Manage your own context: fold finished work into a summary, restore it, or search inside folds.",
		);
		expect(tool.description).toContain(
			"- Preserve any output you still need verbatim. The step making the fold call stays in context.",
		);
		expect(tool.promptSnippet).toBe(
			"Fold when reminded or after a long finished stretch. Use a summary alone, skip status, and never fold after every step.",
		);
		expect(tool.promptGuidelines).toEqual([
			"Use context_fold to manage finished work. Fold when a context reminder asks. On your own, fold only after a long stretch of finished tool work. Supply a summary, omit from and to, and skip status. Never fold after every step. You can send the fold with your next tool calls in the same reply, saving a request.",
		]);
		expect(JSON.parse(JSON.stringify(tool.parameters))).toEqual({
			type: "object",
			properties: {
				action: { type: "string", enum: ["status", "fold", "unfold", "search"], description: "What to do." },
				from: { type: "string", description: "fold: start id. Defaults to the oldest unfolded step." },
				to: { type: "string", description: "fold: end id. Defaults to the newest finished step." },
				summary: { type: "string", description: "fold: what replaces the range; everything later steps need from it." },
				fold_id: { type: "string", description: "unfold: id of the fold to restore." },
				query: { type: "string", description: "search: text to look for inside folds, case-insensitive." },
			},
			required: ["action"],
		});
	});

	it("declares byte-identical definitions every time it is created", () => {
		const first = createContextFoldToolDefinition(undefined);
		const second = createContextFoldToolDefinition(createHost(createLog()));
		const declaration = (tool: typeof first) => JSON.stringify([tool.name, tool.description, tool.parameters]);
		expect(declaration(second)).toBe(declaration(first));
	});

	it("fails outside the main session", async () => {
		await expect(call(undefined, { action: "status" })).rejects.toThrow(
			"context_fold is only available in the main session",
		);
	});

	it("rejects unknown actions and missing action-specific fields", async () => {
		const host = createHost(scenario());
		await expect(call(host, { action: "squash" })).rejects.toThrow(
			"unknown action `squash`; use status, fold, unfold or search",
		);
		await expect(call(host, { action: " fold ", to: "a2" })).rejects.toThrow("summary must not be empty");
		await expect(call(host, { action: "fold", from: "a1", to: "a2", summary: "  " })).rejects.toThrow(
			"summary must not be empty",
		);
		await expect(call(host, { action: "unfold" })).rejects.toThrow("fold_id is required for this action");
		await expect(call(host, { action: "search", query: " " })).rejects.toThrow("query is required for this action");
		expect(host.decisions).toBe(2);
	});

	it("reports the status from the host's branch and context fill", async () => {
		const text = await call(createHost(scenario()), { action: "status" });
		expect(text.split("\n").slice(0, 2)).toEqual([
			"Context: about 1234 of 200000 tokens (0%).",
			"Foldable steps, oldest first (3):",
		]);
	});

	it("folds through one atomic append and reports the new fold", async () => {
		const log = scenario();
		const host = createHost(log);
		const text = await call(host, { action: "fold", from: "a1", to: "a2", summary: "found it" });
		const entry = log.entries.at(-1);
		expect(entry).toMatchObject({ id: "e1", type: "custom", customType: "context_fold" });
		const data = entry?.type === "custom" ? entry.data : undefined;
		expect(data).toMatchObject({ firstEntryId: "a1", lastEntryId: "r-a2", summary: "found it", steps: 2 });
		const tokens = typeof data === "object" && data !== null && "foldedTokens" in data ? data.foldedTokens : 0;
		expect(text).toBe(
			`Folded 2 step(s), about ${tokens} tokens, into fold e1. From your next request on, the summary stands in for them; unfold e1 restores them.`,
		);
		expect(foldReplacements(branchOf(log)).map((replacement) => replacement.firstEntryId)).toEqual(["a1"]);
	});

	it("treats empty bounds like omitted ones and folds the default range", async () => {
		const log = scenario();
		const text = await call(createHost(log), { action: "fold", from: "", to: " ", summary: "found it" });
		const entry = log.entries.at(-1);
		const data = entry?.type === "custom" ? entry.data : undefined;
		expect(data).toMatchObject({ firstEntryId: "a1", lastEntryId: "r-a3", summary: "found it", steps: 3 });
		expect(text).toMatch(/^Folded 3 step\(s\)/);
	});

	it("says how much an extension re-sends without the prompt cache", async () => {
		const log = scenario();
		const host = createHost(log);
		await call(host, { action: "fold", from: "a1", to: "a2", summary: "first" });
		const text = await call(host, { action: "fold", from: "e1", to: "a3", summary: "wider" });
		expect(text).toMatch(
			/^Folded 3 step\(s\), about \d+ tokens, into fold e2\. From your next request on, the summary stands in for them; unfold e2 restores them\. This extends fold e1, so the context is rewritten from its start: about \d+ tokens after it, plus the new summary, are re-sent without the prompt cache\.$/,
		);
	});

	it("unfolds through one atomic append and says how much is re-sent", async () => {
		const log = scenario();
		const host = createHost(log);
		await call(host, { action: "fold", from: "a1", to: "a2", summary: "first" });
		const text = await call(host, { action: "unfold", fold_id: "e1" });
		expect(log.entries.at(-1)).toMatchObject({ id: "e2", customType: "context_unfold", data: { foldId: "e1" } });
		expect(text).toMatch(
			/^Unfolded e1\. From your next request on, its steps are back in the context\. The context is rewritten from the start of e1: up to about \d+ tokens are re-sent without the prompt cache, fewer if e1 is only minutes old, because the provider may still hold the restored context from before it\.$/,
		);
		expect(foldReplacements(branchOf(log))).toEqual([]);
	});

	it("searches inside folds", async () => {
		const log = scenario();
		const host = createHost(log);
		expect(await call(host, { action: "search", query: "needle" })).toBe(
			'No match for "needle" inside the folds in force.',
		);
		await call(host, { action: "fold", from: "a1", to: "a2", summary: "first" });
		const text = await call(host, { action: "search", query: "needle" });
		expect(text.split("\n")[0]).toBe('1 match(es) for "needle":');
		expect(text.split("\n")[1]).toMatch(/^- fold e1 \(entry r-a1\): x+ needle$/);
	});

	it("appends nothing when the plan is rejected", async () => {
		const log = scenario();
		const host = createHost(log);
		const before = log.entries.length;
		await expect(call(host, { action: "fold", from: "a2", to: "a3", summary: "s" })).rejects.toThrow(
			/^folds go in order: start at a1/,
		);
		await expect(call(host, { action: "unfold", fold_id: "a1" })).rejects.toThrow(
			"a1 is not a fold in force. No fold is in force.",
		);
		expect(log.entries.length).toBe(before);
		expect(log.leaf).toBe("r-now");
	});

	it("appends nothing and surfaces the error when the write fails", async () => {
		const log = scenario();
		const host = createHost(log, async () => {
			throw new Error("disk full");
		});
		await expect(call(host, { action: "fold", from: "a1", to: "a2", summary: "s" })).rejects.toThrow("disk full");
		expect(log.entries.at(-1)?.id).toBe("r-now");
		expect(foldReplacements(branchOf(log))).toEqual([]);
	});

	it("validates concurrent folds against the branch at append time, not a stale status", async () => {
		const log = scenario();
		const host = createHost(log);
		const results = await Promise.allSettled([
			call(host, { action: "fold", from: "a1", to: "a2", summary: "one" }),
			call(host, { action: "fold", from: "a1", to: "a2", summary: "two" }),
		]);
		expect(results[0]?.status).toBe("fulfilled");
		expect(results[1]).toMatchObject({
			status: "rejected",
			reason: new Error(
				'a1 is already folded into e1. Use context_fold with action "fold" and this summary, omitting "from" and "to".',
			),
		});
		expect(log.entries.filter((entry) => entry.type === "custom")).toHaveLength(1);
	});
});
