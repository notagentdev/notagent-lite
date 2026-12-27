import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type Message,
	type RetryCallbacks,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
	generateSummaryWithUsage,
	prepareCompaction,
	SummarizationError,
	serializeConversation,
} from "../../src/compaction/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import type { CompactionEntry } from "../../src/session/types.ts";
import { assistant, branch, promptOf, provider, timestamp, tool, user } from "./fixtures.ts";

const retry = { enabled: true, maxRetries: 1, baseDelayMs: 0 };
const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 10 };

describe("summarization", () => {
	it("serializes the pi conversation format, bounds tool output and leaves thinking out", () => {
		const calls = [
			fauxThinking("invisible"),
			fauxText("examining"),
			fauxToolCall("read", { path: "a.ts" }, { id: "read" }),
		];
		const reply = fauxAssistantMessage(calls);
		const result: Message = {
			role: "toolResult",
			toolCallId: "read",
			toolName: "read",
			isError: false,
			timestamp: 0,
			content: [{ type: "text", text: `${"x".repeat(2000)}end` }],
		};
		expect(serializeConversation([{ role: "user", content: "please inspect", timestamp: 0 }, reply, result])).toBe(
			`[User]: please inspect\n\n[Assistant]: examining\n\n[Assistant tool calls]: read(path="a.ts")\n\n[Tool result]: ${"x".repeat(2000)}\n\n[... 3 more characters truncated]`,
		);
	});

	it("updates the actual previous summary and records cumulative file operations", async () => {
		const faux = provider();
		const older: CompactionEntry = {
			type: "compaction",
			id: "c",
			parentId: null,
			timestamp,
			summary: "previous facts",
			firstKeptEntryId: "u",
			tokensBefore: 400,
			details: { readFiles: ["old.ts", "now-modified.ts"], modifiedFiles: ["old-edit.ts"] },
		};
		const calls = [
			fauxToolCall("write", { path: "now-modified.ts" }, { id: "write" }),
			fauxToolCall("read", { path: "new.ts" }, { id: "read" }),
		];
		const entries = branch(
			user("u", "earlier retained"),
			older,
			assistant("a", calls),
			tool("w", "write", "ok", undefined, "write"),
			tool("r", "read", "contents"),
			user("next", "R".repeat(60)),
		);
		const preparation = prepareCompaction(entries, settings);
		if (!preparation) throw new Error("Expected a compaction preparation");
		faux.setResponses([
			(context, options) => {
				expect(promptOf(context)).toContain("<previous-summary>\nprevious facts\n</previous-summary>");
				expect(promptOf(context)).toContain("[User]: earlier retained");
				expect(promptOf(context)).toContain("Additional focus: focus here");
				expect(options).toMatchObject({
					sessionId: "route",
					cacheRetention: "none",
					reasoning: "low",
					maxTokens: 4096,
				});
				return fauxAssistantMessage("updated checkpoint");
			},
		]);
		const result = await compact(
			preparation,
			faux.model,
			undefined,
			undefined,
			"focus here",
			undefined,
			"low",
			faux.stream,
			undefined,
			undefined,
			undefined,
			"route",
		);
		expect(result).toMatchObject({
			previousCompactionId: "c",
			firstKeptEntryId: "next",
			usage: { input: expect.any(Number) },
			details: { readFiles: ["new.ts", "old.ts"], modifiedFiles: ["now-modified.ts", "old-edit.ts"] },
		});
		expect(result.summary).toBe(
			"updated checkpoint\n\n<read-files>\nnew.ts\nold.ts\n</read-files>\n\n<modified-files>\nnow-modified.ts\nold-edit.ts\n</modified-files>",
		);
		expect(result.attempts).toHaveLength(1);
	});

	it("replays the committed checkpoint, prompt state and retained input from an actual session", async () => {
		const session = SessionManager.inMemory();
		await session.appendMessage({ role: "system", content: "system state", timestamp: 0 });
		await session.appendMessage({ role: "user", content: "older input", timestamp: 0 });
		const kept = await session.appendMessage({ role: "user", content: "R".repeat(60), timestamp: 0 });
		const first = prepareCompaction(session.getBranch(), settings);
		if (!first) throw new Error("Expected a compaction preparation");

		const faux = provider();
		faux.setResponses([fauxAssistantMessage("checkpoint"), fauxAssistantMessage("checkpoint")]);
		const generate = (prep: typeof first) =>
			compact(prep, faux.model, undefined, undefined, undefined, undefined, undefined, faux.stream);
		const result = await generate(first);
		const firstId = await session.appendCompaction(
			result.summary,
			result.firstKeptEntryId,
			result.tokensBefore,
			result.details,
		);
		expect(session.getEntry(firstId)).toMatchObject({
			type: "compaction",
			id: firstId,
			firstKeptEntryId: kept,
			systemMessage: result.systemMessage && {
				...result.systemMessage,
				timestamp: expect.any(Number),
			},
		});
		expect(session.buildSessionProjection().messages).toMatchObject([
			{ role: "system", content: "system state" },
			{ role: "compactionSummary", summary: "checkpoint" },
			{ role: "user", content: "R".repeat(60) },
		]);

		const next = await session.appendMessage({ role: "user", content: "S".repeat(60), timestamp: 0 });
		const second = prepareCompaction(session.getBranch(), settings);
		if (!second) throw new Error("Expected a second compaction preparation");
		const repeated = await generate(second);
		const secondId = await session.appendCompaction(
			repeated.summary,
			repeated.firstKeptEntryId,
			repeated.tokensBefore,
			repeated.details,
		);
		expect(repeated.previousCompactionId).toBe(firstId);
		expect(secondId).not.toBe(firstId);
		expect(session.getEntry(secondId)).toMatchObject({ summary: result.summary, firstKeptEntryId: next });
	});

	it("uses one request with pi's history and turn-prefix formats for a split turn", async () => {
		const faux = provider();
		const entries = branch(
			user("u1", "older request"),
			assistant("a1", "old answer"),
			user("u2", "current request"),
			assistant("a2", "earlier progress"),
			assistant("a3", "R".repeat(80)),
		);
		const preparation = prepareCompaction(entries, settings);
		if (!preparation) throw new Error("Expected a compaction preparation");
		expect(preparation.isSplitTurn).toBe(true);
		faux.setResponses([
			(context) => {
				expect(promptOf(context)).toContain("[User]: older request");
				expect(promptOf(context)).toContain("[User]: current request");
				expect(promptOf(context)).toContain("## Original Request");
				return fauxAssistantMessage("checkpoint\n\n**Turn Context (split turn):**\n\nkeep going");
			},
		]);
		const result = await compact(
			preparation,
			faux.model,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			faux.stream,
		);
		expect(result.summary).toContain("**Turn Context (split turn):**");
		expect(faux.state.callCount).toBe(1);
	});

	it("carries the previous summary verbatim when only a split-turn prefix needs summarizing", async () => {
		const faux = provider();
		const recent = user("u", "current request");
		const checkpoint: CompactionEntry = {
			type: "compaction",
			id: "c",
			parentId: null,
			timestamp,
			summary: "unchanged history",
			firstKeptEntryId: recent.id,
			tokensBefore: 40,
		};
		const prep = prepareCompaction(branch(recent, checkpoint, assistant("a", "R".repeat(80))), settings);
		if (!prep) throw new Error("Expected a compaction preparation");
		faux.setResponses([fauxAssistantMessage("prefix")]);
		const result = await compact(prep, faux.model, undefined, undefined, undefined, undefined, undefined, faux.stream);
		expect(result.summary).toBe("unchanged history\n\n---\n\n**Turn Context (split turn):**\n\nprefix");
	});

	it("returns failed retry usage as well as successful usage", async () => {
		const faux = provider();
		faux.setResponses([
			fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("finished"),
		]);
		const result = await generateSummaryWithUsage(
			[],
			faux.model,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			faux.stream,
			undefined,
			retry,
		);
		expect(result.text).toBe("finished");
		expect(result.attempts).toHaveLength(2);
		expect(result.attempts[0]?.usage.input).toBeGreaterThan(0);
		expect(result.attempts[1]?.usage).toEqual(result.usage);
	});

	it.each(["error", "length", "toolUse"] as const)(
		"rejects a %s completion with its billed usage attached",
		async (stopReason) => {
			const faux = provider();
			faux.setResponses([fauxAssistantMessage("partial", { stopReason, errorMessage: "provider error" })]);
			const result = generateSummary(
				[],
				faux.model,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				faux.stream,
			);
			await expect(result).rejects.toBeInstanceOf(SummarizationError);
			await expect(result).rejects.toMatchObject({
				aborted: false,
				attempts: [{ usage: { input: expect.any(Number) } }],
			});
		},
	);

	it("rejects pre-aborted requests and requests whose serialized prompts exceed the model window", async () => {
		const faux = provider(300);
		const generate = (signal?: AbortSignal) =>
			generateSummaryWithUsage(
				[user("u", "X".repeat(2000)).message],
				faux.model,
				undefined,
				undefined,
				undefined,
				signal,
				undefined,
				undefined,
				undefined,
				faux.stream,
			);
		await expect(generate(AbortSignal.abort())).rejects.toMatchObject({ aborted: true, attempts: [] });
		await expect(generate()).rejects.toThrow(/exceeds the model context window/);
		expect(faux.state.callCount).toBe(0);
	});

	const manyMessages = () =>
		Array.from({ length: 40 }, (...[, index]) => user(`m${index}`, `fact-${index} ${"x".repeat(1000)}`));
	const summarizeWith = (faux: ReturnType<typeof provider>, entries: Parameters<typeof prepareCompaction>[0]) => {
		const preparation = prepareCompaction(entries, settings);
		if (!preparation) throw new Error("Expected a compaction preparation");
		return compact(preparation, faux.model, undefined, undefined, "focus", undefined, "off", faux.stream);
	};

	it("summarizes a history larger than the model window in parts that carry the summary along", async () => {
		const faux = provider(6000);
		const prompts: string[] = [];
		faux.setResponses(
			Array.from({ length: 12 }, () => (context: Parameters<typeof promptOf>[0]) => {
				prompts.push(promptOf(context));
				return fauxAssistantMessage(`checkpoint ${prompts.length}`);
			}),
		);
		const result = await summarizeWith(faux, branch(...manyMessages(), user("next", "R".repeat(60))));
		expect(prompts.length).toBeGreaterThan(1);
		expect(result.summary).toBe(`checkpoint ${prompts.length}`);
		expect(result.attempts).toHaveLength(prompts.length);
		for (let index = 0; index < 40; index++)
			expect(prompts.filter((prompt) => prompt.includes(`fact-${index} `))).toHaveLength(1);
		for (const [index, prompt] of prompts.entries()) {
			expect(prompt.length / 4).toBeLessThan(6000);
			expect(prompt).toContain("Additional focus: focus");
			if (index) expect(prompt).toContain(`<previous-summary>\ncheckpoint ${index}\n</previous-summary>`);
		}
	});

	it("splits one message and one turn that are larger than the model window", async () => {
		const faux = provider(6000);
		const prompts: string[] = [];
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: Parameters<typeof promptOf>[0]) => {
				prompts.push(promptOf(context));
				return fauxAssistantMessage(`part ${prompts.length}`);
			}),
		);
		const steps = Array.from({ length: 30 }, (...[, index]) =>
			assistant(`s${index}`, `step-${index} ${"y".repeat(1000)}`),
		);
		const entries = branch(user("big", `begin ${"z".repeat(40_000)} end`), ...steps, assistant("kept", "R".repeat(60)));
		const result = await summarizeWith(faux, entries);
		expect(result.firstKeptEntryId).toBe("kept");
		expect(prompts.every((prompt) => prompt.length / 4 < 6000)).toBe(true);
		expect(prompts[0]).toContain("begin zzz");
		for (let index = 0; index < 30; index++)
			expect(prompts.filter((prompt) => prompt.includes(`step-${index} `))).toHaveLength(1);
		expect(prompts.join("").split("z").length - 1).toBeGreaterThanOrEqual(40_000);
		expect(result.summary).toContain(`part ${prompts.length}`);
	});

	it("keeps a previous checkpoint intact while summarizing a long split turn with Unicode text", async () => {
		const faux = provider(6000);
		const checkpoint: CompactionEntry = {
			type: "compaction",
			id: "c",
			parentId: null,
			timestamp,
			summary: "prior checkpoint",
			firstKeptEntryId: "u",
			tokensBefore: 40,
		};
		const entries = branch(user("u", "🌊".repeat(30000)), checkpoint, assistant("a", "R".repeat(80)));
		const prompts: string[] = [];
		faux.setResponses(
			Array.from({ length: 10 }, () => (context: Parameters<typeof promptOf>[0]) => {
				prompts.push(promptOf(context));
				return fauxAssistantMessage(`turn part ${prompts.length}`);
			}),
		);
		const result = await summarizeWith(faux, entries);
		expect(prompts.length).toBeGreaterThan(1);
		expect(prompts.join("").split("🌊").length - 1).toBe(30000);
		for (const [index, prompt] of prompts.entries()) {
			expect(prompt).toContain("## Original Request");
			if (index) expect(prompt).toContain(`turn part ${index}`);
		}
		expect(result.summary).toBe(
			`prior checkpoint\n\n---\n\n**Turn Context (split turn):**\n\nturn part ${prompts.length}`,
		);
	});

	it("takes smaller parts when the provider counts more tokens than the estimate", async () => {
		const faux = provider(20_000);
		let calls = 0;
		faux.setResponses(
			Array.from({ length: 12 }, () => (context: Parameters<typeof promptOf>[0]) => {
				calls++;
				return promptOf(context).length > 24_000
					? fauxAssistantMessage([], { stopReason: "error", errorMessage: "context length exceeded" })
					: fauxAssistantMessage(`checkpoint ${calls}`);
			}),
		);
		const result = await summarizeWith(faux, branch(...manyMessages(), user("next", "R".repeat(60))));
		expect(result.summary).toBe(`checkpoint ${calls}`);
	});

	it("keeps reported usage when aborted while the stream function opens the stream", async () => {
		const faux = provider();
		const abort = new AbortController();
		faux.setResponses([fauxAssistantMessage("partial")]);
		const stream: StreamFn = async (model, context, options) => {
			const opened = await faux.stream(model, context, options);
			await opened.result();
			abort.abort();
			return opened;
		};
		const result = generateSummaryWithUsage(
			[],
			faux.model,
			undefined,
			undefined,
			undefined,
			abort.signal,
			undefined,
			undefined,
			undefined,
			stream,
		);
		await expect(result).rejects.toMatchObject({
			name: "AbortError",
			attempts: [{ usage: { input: expect.any(Number) } }],
		});
	});

	it("keeps billed usage when aborted awaiting the terminal stream response", async () => {
		const faux = provider();
		const abort = new AbortController();
		faux.setResponses([
			(context, options) => {
				expect(options?.signal).toBe(abort.signal);
				abort.abort();
				return fauxAssistantMessage("partial");
			},
		]);
		await expect(
			generateSummaryWithUsage(
				[],
				faux.model,
				undefined,
				undefined,
				undefined,
				abort.signal,
				undefined,
				undefined,
				undefined,
				faux.stream,
			),
		).rejects.toMatchObject({
			aborted: true,
			usage: { input: expect.any(Number) },
			attempts: [{ usage: { input: expect.any(Number) } }],
		});
	});

	it("settles cancellation when the stream never terminates and keeps partial usage already received", async () => {
		const faux = provider();
		const abort = new AbortController();
		const opened = createAssistantMessageEventStream();
		const started = Promise.withResolvers<void>();
		const expiry = Promise.withResolvers<() => void>();
		const cleanup = vi.fn();
		const stream: StreamFn = () => {
			started.resolve();
			return opened;
		};
		const summary = generateSummaryWithUsage(
			[],
			faux.model,
			undefined,
			undefined,
			undefined,
			abort.signal,
			undefined,
			undefined,
			undefined,
			stream,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				abortGraceMs: 17,
				scheduleAbortGrace(expire, delay) {
					expect(delay).toBe(17);
					expiry.resolve(expire);
					return cleanup;
				},
			},
		);
		const expectedUsage = {
			input: 13,
			output: 7,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const partial = { ...fauxAssistantMessage("partial"), usage: expectedUsage };
		const rejection = expect(summary).rejects.toMatchObject({
			name: "AbortError",
			usage: expectedUsage,
			attempts: [{ usage: expectedUsage }],
		});
		await started.promise;
		opened.push({ type: "start", partial });
		abort.abort();
		const expire = await expiry.promise;
		// Let the event observer read the partial update before firing the injected timer.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expire();
		await rejection;
		expect(cleanup).toHaveBeenCalledOnce();
		opened.end();
	});

	it("settles cancellation even when the stream opening promise never resolves", async () => {
		const faux = provider();
		const abort = new AbortController();
		const started = Promise.withResolvers<void>();
		const stream: StreamFn = () => {
			started.resolve();
			return new Promise(() => {});
		};
		const summary = generateSummaryWithUsage(
			[],
			faux.model,
			undefined,
			undefined,
			undefined,
			abort.signal,
			undefined,
			undefined,
			undefined,
			stream,
			undefined,
			undefined,
			undefined,
			undefined,
			{ abortGraceMs: 0 },
		);
		const rejection = expect(summary).rejects.toMatchObject({ name: "AbortError", attempts: [] });
		await started.promise;
		abort.abort();
		await rejection;
	});

	it.each(["onRetryScheduled", "onRetryAttemptStart", "onRetryFinished"] as const)(
		"retains the completed attempt records when aborted during %s",
		async (hook) => {
			const faux = provider();
			const abort = new AbortController();
			faux.setResponses([
				fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "503 service unavailable" }),
				fauxAssistantMessage("finished"),
			]);
			const callbacks: RetryCallbacks = {
				[hook]: () => {
					abort.abort();
					return new Promise<void>(() => {});
				},
			};
			await expect(
				generateSummaryWithUsage(
					[],
					faux.model,
					undefined,
					undefined,
					undefined,
					abort.signal,
					undefined,
					undefined,
					undefined,
					faux.stream,
					undefined,
					retry,
					callbacks,
				),
			).rejects.toMatchObject({ aborted: true });
			expect(faux.state.callCount).toBe(hook === "onRetryFinished" ? 2 : 1);
		},
	);

	it("returns prior usage when aborting during retry backoff", async () => {
		const faux = provider();
		const abort = new AbortController();
		faux.setResponses([
			fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "503 service unavailable" }),
		]);
		const callbacks: RetryCallbacks = {
			onRetryScheduled: () => {
				setTimeout(() => abort.abort(), 10);
			},
		};
		await expect(
			generateSummaryWithUsage(
				[],
				faux.model,
				undefined,
				undefined,
				undefined,
				abort.signal,
				undefined,
				undefined,
				undefined,
				faux.stream,
				undefined,
				{ ...retry, baseDelayMs: 60000 },
				callbacks,
			),
		).rejects.toMatchObject({ aborted: true, attempts: [{ usage: { input: expect.any(Number) } }] });
		expect(faux.state.callCount).toBe(1);
	});
});
