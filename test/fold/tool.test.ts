import { randomUUID } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
	type ContextFoldHost,
	createContextFoldToolDefinition,
	FoldAnalysis,
	type FoldEntryAppend,
	foldReplacements,
} from "../../src/fold/index.ts";
import {
	addCustom,
	addFold,
	addMessage,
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
		contextTokens: () => 1234,
		sessionId: randomUUID(),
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
		expect(tool.description).toContain(
			"- restore_to_file: when you need exact content, save the transcript behind `fold_id` and use read or grep on the returned path. The fold stays in force and the prompt cache is preserved.",
		);
		expect(tool.description).toContain(
			"- unfold: restores the steps behind `fold_id` into the live context. This re-sends everything from the fold's start without the prompt cache unless the provider still has the restored prefix.",
		);
		expect(tool.description).toContain(
			"- For your future self, keep the current goal and constraints, open work, decisions and reasons, paths with line numbers, exact identifiers and values, commands and outcomes, exact error strings and fixes, and lessons from dead ends. Omit narration, repeated reads, and logs whose results you have extracted.",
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
				action: {
					type: "string",
					enum: ["status", "fold", "read", "restore_to_file", "unfold", "search"],
					description: "What to do.",
				},
				from: { type: "string", description: "fold: start id. Defaults to the oldest unfolded step." },
				to: { type: "string", description: "fold: end id. Defaults to the newest finished step." },
				summary: { type: "string", description: "fold: what replaces the range; everything later steps need from it." },
				fold_id: { type: "string", description: "restore_to_file or unfold: id of an active fold." },
				entry_id: { type: "string", description: "read: id of a folded result." },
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
			"unknown action `squash`; use status, fold, read, restore_to_file, unfold or search",
		);
		await expect(call(host, { action: " fold ", to: "a2" })).rejects.toThrow("summary must not be empty");
		await expect(call(host, { action: "fold", from: "a1", to: "a2", summary: "  " })).rejects.toThrow(
			"summary must not be empty",
		);
		await expect(call(host, { action: "unfold" })).rejects.toThrow("fold_id is required for this action");
		await expect(call(host, { action: "restore_to_file" })).rejects.toThrow("fold_id is required for this action");
		await expect(call(host, { action: "read" })).rejects.toThrow("entry_id is required for this action");
		await expect(call(host, { action: "search", query: " " })).rejects.toThrow("query is required for this action");
		expect(host.decisions).toBe(2);
	});

	it("reports the status from the host's branch and estimated context tokens", async () => {
		const text = await call(createHost(scenario()), { action: "status" });
		expect(text.split("\n").slice(0, 2)).toEqual(["Context: about 1234 tokens.", "Foldable steps, oldest first (3):"]);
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

	it("returns one folded result with its call, and saves a long one to a file", async () => {
		const log = createLog();
		addMessage(log, "u1", user("find the bug"));
		addStep(log, "a1", `${BIG} needle`);
		addStep(log, "a2", "y".repeat(20_000));
		addStep(log, "now", "in flight");
		const host = createHost(log);
		await expect(call(host, { action: "read", entry_id: "r-a1" })).rejects.toThrow(
			"r-a1 is not inside a fold in force.",
		);
		await call(host, { action: "fold", summary: "found it" });
		const prior = project(log);
		expect(await call(host, { action: "read", entry_id: "r-a1" })).toBe(
			`grep {"pattern":"term-a1"}\n\n[r-a1] toolResult call-a1: grep\n${BIG} needle`,
		);
		const saved = await call(host, { action: "read", entry_id: "r-a2" });
		const path = saved.match(/^Saved r-a2 \(\d+ characters\) to (.+)\. Use read or grep on this path\.$/)?.[1];
		if (!path) throw new Error(saved);
		try {
			expect(await readFile(path, "utf8")).toContain("y".repeat(20_000));
		} finally {
			await rm(path, { force: true });
		}
		await expect(call(host, { action: "read", entry_id: "r-now" })).rejects.toThrow("not inside a fold in force");
		await expect(call(host, { action: "read", entry_id: "missing" })).rejects.toThrow("not inside a fold in force");
		expect(project(log)).toEqual(prior);
	});

	it("restores an ordered transcript with original messages, calls, results, images, and a nested fold", async () => {
		const log = createLog();
		addMessage(
			log,
			"a1",
			assistant("First assistant text", [
				{ id: "call-read", name: "read", arguments: { path: "source.ts" } },
				{ id: "call-image", name: "read", arguments: { path: "image.png" } },
			]),
		);
		addMessage(log, "r1", toolResult("call-read", "line one\nline two", "read"));
		addMessage(log, "r2", {
			...toolResult("call-image", "Image result", "read"),
			content: [
				{ type: "text", text: "Image result" },
				{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
			],
		});
		addMessage(log, "u1", user("What about the other result?"));
		addStep(log, "a2", "needle");
		addFold(log, "inner", {
			firstEntryId: "a1",
			lastEntryId: "r2",
			summary: "First summary",
			steps: 1,
			foldedTokens: 1000,
		});
		addMessage(log, "u2", user("Record that as well."));
		addMessage(log, "a3", assistant("Last assistant text"));
		addMessage(log, "now", assistant("Newest step"));
		addFold(log, "outer", {
			firstEntryId: "a1",
			lastEntryId: "a3",
			summary: "Outer summary",
			steps: 3,
			foldedTokens: 2000,
		});
		addMessage(log, "outside", user("Outside this fold"));
		const host = createHost(log);
		expect(
			host
				.analysis()
				.fold("outer")
				?.covered.map(({ id }) => id),
		).toEqual(["inner"]);
		const prior = project(log);
		const input = { action: "restore_to_file", fold_id: "outer" };
		const result = await call(host, input);
		const path = result.match(/^Saved the transcript of fold outer to (.+)\. Use read or grep/)?.[1];
		if (!path) throw new Error(result);
		try {
			expect(result).toBe(
				`Saved the transcript of fold outer to ${path}. Use read or grep on this path. The fold stays in force and the prompt cache is preserved.`,
			);
			const file = await readFile(path, "utf8");
			expect(file.match(/^\[\w[\w-]*\] (?:assistant|toolResult|custom|user)\b/gm)).toEqual([
				"[a1] assistant",
				"[r1] toolResult",
				"[r2] toolResult",
				"[u1] user",
				"[a2] assistant",
				"[r-a2] toolResult",
				"[inner] custom",
				"[u2] user",
				"[a3] assistant",
			]);
			for (const text of [
				"First assistant text",
				'[Tool call call-read: read]\n{\n  "path": "source.ts"\n}',
				'[Tool call call-image: read]\n{\n  "path": "image.png"\n}',
				"[r1] toolResult call-read: read\nline one\nline two",
				"[r2] toolResult call-image: read\nImage result\n[Image: image/png, 5 bytes, not included]",
				'"summary": "First summary"',
				"[u1] user\nWhat about the other result?",
				"[r-a2] toolResult call-a2: grep\nneedle",
				"[u2] user\nRecord that as well.",
				"Last assistant text",
			])
				expect(file).toContain(text);
			expect(file).not.toContain("Outside this fold");
			const first = await stat(path);
			const reopenedHost = { ...createHost(log), sessionId: host.sessionId };
			expect(await call(reopenedHost, input)).toBe(result);
			expect(await stat(path)).toMatchObject({ ino: first.ino, mtimeMs: first.mtimeMs });
			expect(host.decisions).toBe(0);
			expect(log.leaf).toBe("outside");
			expect(project(log)).toEqual(prior);
		} finally {
			await rm(path, { force: true });
		}
	});

	it("rejects unknown and inactive fold ids without appending anything", async () => {
		const log = scenario();
		const host = createHost(log);
		await call(host, { action: "fold", summary: "first" });
		await expect(call(host, { action: "restore_to_file", fold_id: "unknown" })).rejects.toThrow(
			"unknown is not a fold in force. The folds in force are e1.",
		);
		addUnfold(log, "unfolded", "e1");
		await expect(call(host, { action: "restore_to_file", fold_id: "e1" })).rejects.toThrow(
			"e1 is not a fold in force. No fold is in force.",
		);
		expect(log.leaf).toBe("unfolded");
		expect(host.decisions).toBe(1);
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
