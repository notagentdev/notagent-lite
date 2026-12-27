import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	BranchSummaryBudgetError,
	collectEntriesForBranchSummary,
	estimateRequestTokens,
	generateBranchSummary,
	prepareBranchEntries,
} from "../../src/compaction/index.ts";
import { PendingToolCallsError } from "../../src/session/index.ts";
import type { BranchSummaryEntry, SessionEntry } from "../../src/session/types.ts";
import { assistant, branch, promptOf, provider, timestamp, tool, user } from "./fixtures.ts";

describe("branch summarization", () => {
	it("collects the abandoned suffix after the deepest common ancestor", () => {
		const left = branch(user("root", "root"), user("split", "shared"), user("l1", "left"), user("l2", "left leaf"));
		const right = branch(user("root", "root"), user("split", "shared"), user("r1", "right"));
		const session = { getBranch: (id?: string) => (id === "r1" ? right : left) };
		expect(collectEntriesForBranchSummary(session, "l2", "r1")).toEqual({
			entries: left.slice(2),
			commonAncestorId: "split",
		});
		expect(collectEntriesForBranchSummary(session, null, "r1")).toEqual({ entries: [], commonAncestorId: null });
	});

	it.each([-10, 0])("admits nothing with a branch budget of %s tokens", async (budget) => {
		const faux = provider(800);
		const entries = branch(user("u", "long abandoned branch".repeat(100)));
		expect(prepareBranchEntries(entries, budget)).toMatchObject({ messages: [], totalTokens: 0 });
		await expect(
			generateBranchSummary(entries, {
				model: faux.model,
				signal: new AbortController().signal,
				reserveTokens: 800 - budget,
				streamFn: faux.stream,
			}),
		).resolves.toMatchObject({ budgetError: expect.any(BranchSummaryBudgetError), attempts: [] });
		expect(faux.state.callCount).toBe(0);
	});

	it("returns a typed budget error for an oversized branch and reserves empty success for an empty branch", async () => {
		const faux = provider(800);
		const options = {
			model: faux.model,
			signal: new AbortController().signal,
			reserveTokens: 150,
			streamFn: faux.stream,
		};
		const entries = branch(user("older", "older evidence"), user("latest", "huge".repeat(1000)));
		const failed = await generateBranchSummary(entries, options);
		expect(failed.budgetError).toBeInstanceOf(BranchSummaryBudgetError);
		expect(failed.summary).toBeUndefined();
		expect(await generateBranchSummary([], options)).toEqual({ summary: "No content to summarize", attempts: [] });
		expect(faux.state.callCount).toBe(0);
	});

	it("has nothing to summarize in a branch that holds only metadata", async () => {
		const faux = provider(800);
		const label = { type: "label", id: "l", parentId: null, timestamp, targetId: "u", label: "mark" } as const;
		expect(
			await generateBranchSummary(branch(label), {
				model: faux.model,
				signal: new AbortController().signal,
				reserveTokens: 150,
				streamFn: faux.stream,
			}),
		).toEqual({ summary: "No content to summarize", attempts: [] });
	});

	it("budgets the serialized text and never splits included tool evidence", () => {
		const entries = branch(
			user("u", "old".repeat(1000)),
			assistant("a", fauxToolCall("read", { path: "a.ts" }, { id: "call" })),
			tool("r", "call", "test failed"),
			user("last", "recent"),
		);
		const small = prepareBranchEntries(entries, 10);
		expect(small.messages).toEqual([user("last", "recent").message]);
		expect(small.totalTokens).toBeLessThanOrEqual(10);
		expect(prepareBranchEntries(entries, 50).messages.map(({ role }) => role)).toEqual([
			"assistant",
			"toolResult",
			"user",
		]);
	});

	it("sends linked evidence, bounds tool results and carries nested file operations from trimmed history", async () => {
		const faux = provider(1350);
		const nested = {
			calls: [{ id: "nested", name: "edit", arguments: { path: "nested.ts" }, status: "ok" as const }],
			complete: true,
		};
		const inherited: BranchSummaryEntry = {
			type: "branch_summary",
			id: "branch",
			fromId: "tree",
			parentId: null,
			timestamp,
			summary: "earlier branch",
			details: { readFiles: ["prior.ts"], modifiedFiles: ["prior-edit.ts"] },
		};
		const replaced: SessionEntry = {
			type: "context_edit",
			id: "edit",
			parentId: null,
			timestamp,
			targetId: "recent",
			replacement: { content: "edited question" },
		};
		const entries = branch(
			inherited,
			{ ...inherited, id: "extension", fromHook: true, details: { readFiles: ["private.ts"] } },
			assistant("old-call", fauxToolCall("read", { path: "very-old.ts" }, { id: "old" })),
			tool("old-result", "old", "irrelevant".repeat(1000), nested),
			user("recent", "original question"),
			assistant("a", fauxToolCall("read", { path: "failure.ts" }, { id: "inspect" })),
			tool("r", "inspect", `ASSERTION FAILED ${"A".repeat(3500)}never included`),
			replaced,
		);
		faux.setResponses([
			(context, options) => {
				const prompt = promptOf(context);
				expect(prompt).toContain("## Goal");
				expect(prompt).toContain("Additional focus: testing");
				expect(prompt).toContain("[User]: edited question");
				expect(prompt).toContain('inspect: read(path="failure.ts")');
				expect(prompt).toContain("[Tool result inspect (error)]: ASSERTION FAILED");
				expect(prompt).toContain("more characters truncated");
				expect(prompt).not.toContain("never included");
				expect(prompt).not.toContain("irrelevant");
				expect(estimateRequestTokens({ messages: context.messages })).toBeLessThanOrEqual(1050);
				expect(options?.maxTokens).toBeGreaterThanOrEqual(300);
				return fauxAssistantMessage("Investigated the failing assertion.");
			},
		]);
		const result = await generateBranchSummary(entries, {
			model: faux.model,
			signal: new AbortController().signal,
			reserveTokens: 300,
			streamFn: faux.stream,
			customInstructions: "testing",
		});
		expect(result).toMatchObject({
			summary: expect.stringContaining("Summary of that exploration:"),
			readFiles: ["failure.ts", "prior.ts", "very-old.ts"],
			modifiedFiles: ["nested.ts", "prior-edit.ts"],
			attempts: [{ usage: { input: expect.any(Number) } }],
		});
	});

	it("uses projected branch text when the caller supplies a folded range", async () => {
		const faux = provider();
		const entries = branch(user("u", "raw evidence"), assistant("a", "hidden progress"));
		faux.setResponses([
			(context) => {
				expect(promptOf(context)).toContain("[User]: folded evidence");
				expect(promptOf(context)).not.toContain("hidden progress");
				return fauxAssistantMessage("folded branch");
			},
		]);
		await expect(
			generateBranchSummary(
				entries,
				{
					model: faux.model,
					signal: new AbortController().signal,
					streamFn: faux.stream,
				},
				[user("f", "folded evidence").message],
			),
		).resolves.toMatchObject({ summary: expect.stringContaining("folded branch") });
	});

	it("rejects a branch summary with an outstanding call before opening the model stream", async () => {
		const faux = provider();
		const entries = branch(
			assistant("assistant", fauxToolCall("read", { path: "open.txt" }, { id: "pending" })),
			user("later", "legacy input after the call"),
		);
		await expect(
			generateBranchSummary(entries, {
				model: faux.model,
				signal: new AbortController().signal,
				streamFn: faux.stream,
			}),
		).rejects.toBeInstanceOf(PendingToolCallsError);
		expect(faux.state.callCount).toBe(0);
	});

	it("keeps a result when the tool call belongs to the shared ancestor", () => {
		const entries = branch(tool("result", "ancestor-call", "evidence from a shared call"));
		expect(prepareBranchEntries(entries, 50).messages).toEqual([
			tool("result", "ancestor-call", "evidence from a shared call").message,
		]);
	});

	it("returns usage on both failed and cancelled branch requests", async () => {
		const faux = provider();
		const abort = new AbortController();
		const entries = branch(user("user", "question"));
		const request = (signal: AbortSignal) =>
			generateBranchSummary(entries, { model: faux.model, streamFn: faux.stream, signal });
		faux.setResponses([
			fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "insufficient quota" }),
			() => {
				abort.abort();
				return fauxAssistantMessage("partial");
			},
		]);
		await expect(request(new AbortController().signal)).resolves.toMatchObject({
			error: expect.stringContaining("insufficient quota"),
			usage: { input: expect.any(Number) },
			attempts: [{ usage: { input: expect.any(Number) } }],
		});
		await expect(request(abort.signal)).resolves.toMatchObject({
			aborted: true,
			usage: { input: expect.any(Number) },
			attempts: [{ usage: { input: expect.any(Number) } }],
		});
		await expect(request(abort.signal)).resolves.toEqual({ aborted: true, attempts: [] });
		expect(faux.state.callCount).toBe(2);
	});
});
