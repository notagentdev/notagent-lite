import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/core/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

const transient = () =>
	fauxAssistantMessage("failed attempt", { stopReason: "error", errorMessage: "503 service unavailable" });
const retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 };

it("records transient attempts, retries successfully and excludes the failed message from requests", async () => {
	const { runtime, payloads, faux } = await fixture([transient(), fauxAssistantMessage("recovered")], {
		settings: { retry },
		payload: true,
	});
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
	});
	await runtime.prompt("work");
	expect(faux.state.callCount).toBe(2);
	expect(events).toContainEqual({ type: "auto_retry_end", success: true, attempt: 1, finalError: undefined });
	expect(payloads[1]?.map(text)).not.toContain("failed attempt");
	expect(runtime.messages.filter((item) => item.role === "assistant").map(text)).toEqual([
		"failed attempt",
		"recovered",
	]);
});

it("exhausts automatic retries and records the final failure", async () => {
	const { runtime, faux } = await fixture([transient(), transient(), transient()], { settings: { retry } });
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
	});
	await runtime.prompt("work");
	expect(faux.state.callCount).toBe(3);
	expect(events).toContainEqual({
		type: "auto_retry_end",
		success: false,
		attempt: 2,
		finalError: "503 service unavailable",
	});
});

it("CORE-09 reports cancellation during retry wait without dispatching another attempt", async () => {
	const { runtime, faux } = await fixture([transient()], { settings: { retry: { ...retry, baseDelayMs: 10000 } } });
	const waiting = deferred();
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
		if (event.type === "auto_retry_start") waiting.resolve();
	});
	const prompt = runtime.prompt("work");
	await waiting.promise;
	expect(runtime.phase).toBe("retry-wait");
	await runtime.abort();
	await prompt;
	expect(faux.state.callCount).toBe(1);
	expect(events).toContainEqual({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
});

it("CORE-09 reports cancellation after a retried stream has started", async () => {
	const { runtime, faux } = await fixture([transient(), fauxAssistantMessage("continuing ".repeat(400))], {
		settings: { retry },
		tokensPerSecond: 2000,
	});
	const startedRetry = deferred();
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
		if (event.type === "message_update" && faux.state.callCount === 2) startedRetry.resolve();
	});
	const prompt = runtime.prompt("work");
	await startedRetry.promise;
	await runtime.abort();
	await prompt;
	expect(events).toContainEqual({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
	expect(faux.state.callCount).toBe(2);
});

const compaction = { enabled: true, reserveTokens: 100, keepRecentTokens: 15 };
const old = "old evidence ".repeat(20);
const history = [fauxAssistantMessage(old), fauxAssistantMessage("previous reply")];

it("CORE-13 checks the final physical request after a large new prompt is admitted", async () => {
	const longHistory = "old evidence ".repeat(280);
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(longHistory),
			fauxAssistantMessage("previous reply"),
			fauxAssistantMessage("checkpoint"),
			fauxAssistantMessage("answer"),
		],
		{
			models: [{ id: "small", contextWindow: 2400 }],
			activeTools: [],
			folding: false,
			settings: { compaction },
			payload: true,
		},
	);
	await runtime.prompt("first");
	await runtime.prompt("second");
	const request = "recent user input ".repeat(340);
	await runtime.prompt(request);
	expect(payloads).toHaveLength(4);
	expect(payloads[2]?.map(text).join("\n")).toContain(longHistory.trim());
	expect(payloads[3]?.map(text).join("\n")).toContain("<summary>\ncheckpoint");
	expect(payloads[3]?.map(text)).toContain(request);
	expect(runtime.sessionManager.getEntries().filter(({ type }) => type === "compaction")).toHaveLength(1);
});

it("compacts once and retries overflow without replaying the failed response", async () => {
	const { runtime, payloads } = await fixture(
		[
			...history,
			fauxAssistantMessage("rejected request", { stopReason: "error", errorMessage: "context length exceeded" }),
			fauxAssistantMessage("recovered checkpoint"),
			fauxAssistantMessage("final"),
		],
		{ settings: { compaction }, payload: true },
	);
	await runtime.prompt("first");
	await runtime.prompt("second");
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
	});
	await runtime.prompt("third");
	expect(payloads).toHaveLength(5);
	expect(events).toContainEqual({ type: "compaction_start", reason: "overflow" });
	expect(payloads[4]?.map(text).join("\n")).toContain("recovered checkpoint");
	expect(payloads[4]?.map(text)).not.toContain("rejected request");
	expect(runtime.messages.some((message) => message.role === "assistant" && text(message) === "final")).toBe(true);
});

it("compacts again when a later prompt of the same run overflows, but not twice for one request", async () => {
	const overflow = () =>
		fauxAssistantMessage("rejected", { stopReason: "error", errorMessage: "context length exceeded" });
	const events: RuntimeEvent[] = [];
	const { runtime, faux } = await fixture(history, { settings: { compaction }, payload: true });
	await runtime.prompt("first");
	await runtime.prompt("second");
	runtime.subscribe((event) => events.push(event));
	const compactions = () => events.filter(({ type }) => type === "compaction_start").length;
	faux.appendResponses([
		overflow(),
		fauxAssistantMessage("checkpoint one"),
		async () => {
			await runtime.followUp("queued");
			return fauxAssistantMessage(old);
		},
		overflow(),
		fauxAssistantMessage("checkpoint two"),
		fauxAssistantMessage("final"),
	]);
	await runtime.prompt("third");
	expect(compactions()).toBe(2);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });

	faux.appendResponses([overflow(), fauxAssistantMessage("checkpoint three"), overflow()]);
	await runtime.prompt(old);
	expect(compactions()).toBe(3);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
});

it("CORE-23 records consumption for each summary attempt including transient failures", async () => {
	const { runtime } = await fixture([...history, transient(), fauxAssistantMessage("checkpoint")], {
		settings: { compaction, retry },
	});
	await runtime.prompt("first");
	await runtime.prompt("second");
	const result = await runtime.compact();
	expect(result.summary).toContain("checkpoint");
	const stats = runtime.getSessionStats();
	const summaries = stats.requests.filter(({ kind }) => kind === "compaction");
	expect(summaries).toHaveLength(2);
	expect(summaries.every(({ usage }) => usage.totalTokens > 0)).toBe(true);
	expect(stats.tokens.total).toBe(stats.requests.reduce((sum, { usage }) => sum + usage.totalTokens, 0));
});

it("explains when a two-message session is too small to compact", async () => {
	const { runtime, session, faux } = await fixture([fauxAssistantMessage("short reply")]);
	await runtime.prompt("short question");
	const before = session.getBranch();
	expect(before).toHaveLength(3);
	await expect(runtime.compact()).rejects.toMatchObject({
		name: "CompactionUnavailableError",
		message: "Nothing to compact (session too small)",
	});
	expect(session.getBranch()).toEqual(before);
	expect(faux.state.callCount).toBe(1);
});

it.each([
	{ source: "provider", reportedTokens: undefined },
	{ source: "extension", reportedTokens: 1234 },
	{ source: "extension reporting zero", reportedTokens: 0 },
])("records the context size for a compaction summary from the $source", async ({ reportedTokens }) => {
	const { runtime, session } = await fixture([...history, fauxAssistantMessage("checkpoint")], {
		settings: { compaction },
		extensions:
			reportedTokens !== undefined
				? [
						(pi) => {
							pi.on("session_before_compact", ({ preparation }) => ({
								compaction: {
									summary: "extension checkpoint",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: reportedTokens,
								},
							}));
						},
					]
				: [],
	});
	await runtime.prompt("first");
	await runtime.prompt("second");
	const reply = runtime.messages.at(-1);
	if (reply?.role !== "assistant") throw new Error("Expected a provider reply");
	expect(reply.usage.totalTokens).toBeGreaterThan(0);
	await session.appendMessage({ role: "user", content: "one more request", timestamp: Date.now() });
	const measuredTokens = required(runtime.getContextUsage()).tokens;
	expect(measuredTokens).toBeGreaterThan(reply.usage.totalTokens);
	const tokensBefore = reportedTokens ?? measuredTokens;
	expect((await runtime.compact()).tokensBefore).toBe(tokensBefore);
	expect(session.getBranch().at(-1)).toMatchObject({ type: "compaction", tokensBefore });
});

it("explains when the last entry already compacted the session", async () => {
	const { runtime, session, faux } = await fixture([...history, fauxAssistantMessage("checkpoint")], {
		settings: { compaction },
	});
	await runtime.prompt("first");
	await runtime.prompt("second");
	await runtime.compact();
	const checkpoint = session.getBranch().at(-1);
	await expect(runtime.compact()).rejects.toMatchObject({
		name: "CompactionUnavailableError",
		message: "Already compacted",
	});
	expect(session.getBranch().at(-1)).toBe(checkpoint);
	expect(faux.state.callCount).toBe(3);
});

it("reports an extension veto as a cancelled compaction", async () => {
	const { runtime, session, faux } = await fixture(history, {
		settings: { compaction },
		extensions: [
			(pi) => {
				pi.on("session_before_compact", () => ({ cancel: true }));
			},
		],
	});
	await runtime.prompt("first");
	await runtime.prompt("second");
	const before = session.getBranch();
	await expect(runtime.compact()).rejects.toThrow("Compaction cancelled");
	expect(session.getBranch()).toEqual(before);
	expect(faux.state.callCount).toBe(2);
});

it("aborts compaction during summarization and never commits a checkpoint", async () => {
	const started = deferred();
	const { runtime } = await fixture(
		[
			...history,
			async (context, options) => {
				if (!context.messages.length || !options?.signal) throw new Error("Expected a cancellable summary request");
				const signal = options.signal;
				started.resolve();
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return fauxAssistantMessage("cancelled summary", { stopReason: "aborted" });
			},
		],
		{ settings: { compaction }, payload: true },
	);
	await runtime.prompt("first");
	await runtime.prompt("second");
	const compacting = runtime.compact();
	const result = expect(compacting).rejects.toThrow("Compaction cancelled");
	await started.promise;
	expect(runtime.phase).toBe("compacting");
	await runtime.abort();
	await result;
	expect(runtime.sessionManager.getEntries().some(({ type }) => type === "compaction")).toBe(false);
	expect(runtime.isIdle).toBe(true);
});

it("reports usage by request, cache-hit rate and context fill", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
	await runtime.prompt("common prefix");
	await runtime.prompt("more input");
	const stats = runtime.getSessionStats();
	expect(stats).toMatchObject({ userMessages: 2, assistantMessages: 2, toolCalls: 0, totalMessages: 4, cost: 0 });
	expect(stats.requests).toHaveLength(2);
	expect(stats.tokens.cacheRead).toBeGreaterThan(0);
	expect(stats.cacheHitRate).toBe(
		stats.tokens.cacheRead / (stats.tokens.input + stats.tokens.cacheRead + stats.tokens.cacheWrite),
	);
	expect(stats.contextUsage?.tokens).toBeGreaterThan(0);
});

it("keeps the queued input lanes across reloads only within their original session", async () => {
	const { runtime, faux } = await fixture();
	await runtime.followUp("follow");
	await runtime.steer("first");
	await runtime.steer("second");
	for (let i = 0; i < 2; i++) {
		await runtime.reload();
		expect(runtime.getSteeringMessages()).toEqual(["first", "second"]);
		expect(runtime.getFollowUpMessages()).toEqual(["follow"]);
		expect(faux.state.callCount).toBe(0);
	}
	await runtime.newSession();
	expect(runtime.pendingMessageCount).toBe(0);
});

it("Cancelling a preflight compaction preserves the prompt without sending it", async () => {
	const started = deferred();
	let summarySignal: AbortSignal | undefined;
	const preflight: string[] = [];
	const { runtime, faux, session } = await fixture(
		[fauxAssistantMessage("old evidence ".repeat(750)), fauxAssistantMessage("recent answer")],
		{
			models: [{ id: "small", contextWindow: 2400 }],
			activeTools: [],
			folding: false,
			settings: { compaction: { ...compaction, enabled: false } },
			extensions: [
				(pi) => {
					pi.on("session_before_compact", async ({ signal }) => {
						summarySignal = signal;
						started.resolve();
						await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
					});
				},
			],
		},
	);
	await runtime.prompt("first");
	await runtime.prompt("recent");
	runtime.setAutoCompactionEnabled(true);
	expect(required(runtime.getContextUsage()).tokens).toBeGreaterThan(2300);
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
	});
	const prompt = runtime.prompt("stays queued", {
		images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
		preflightResult: (disposition) => preflight.push(disposition),
	});
	await started.promise;
	runtime.abortCompaction();
	expect(required(summarySignal).aborted).toBe(true);
	await prompt;
	await runtime.waitForIdle();
	expect(runtime.getFollowUpMessages()).toEqual(["stays queued"]);
	expect(preflight).toEqual(["queued"]);
	expect(session.getEntries()).not.toContainEqual(expect.objectContaining({ type: "compaction" }));
	expect(faux.state.callCount).toBe(2);
	expect(events.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });

	await runtime.reload();
	expect(runtime.getFollowUpMessages()).toEqual(["stays queued"]);
	expect(faux.state.callCount).toBe(2);
	runtime.setAutoCompactionEnabled(false);
	faux.appendResponses([fauxAssistantMessage("new answer"), fauxAssistantMessage("restored answer")]);
	await runtime.prompt("next");
	expect(runtime.pendingMessageCount).toBe(0);
	expect(runtime.messages).toContainEqual(
		expect.objectContaining({
			role: "user",
			content: [
				{ type: "text", text: "stays queued" },
				{ type: "image", mimeType: "image/png", data: "aGVsbG8=" },
			],
		}),
	);
});

it("A transient error after a recovered retry gets its own retry budget, and the first sequence reports success when the retried request completes", async () => {
	const { runtime, faux } = await fixture(
		[
			transient(),
			fauxAssistantMessage(fauxToolCall("read", { path: "not-needed" })),
			transient(),
			fauxAssistantMessage("done"),
		],
		{
			settings: { retry: { ...retry, maxRetries: 1 } },
			extensions: [
				(pi) => {
					pi.on("tool_call", () => ({ block: true, reason: "tool already checked" }));
				},
			],
		},
	);
	const timeline: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "auto_retry_start") timeline.push(`retry:${event.attempt}`);
		if (event.type === "auto_retry_end") timeline.push(`end:${event.attempt}:${event.success}`);
		if (event.type === "tool_execution_start") timeline.push("tool");
	});
	await runtime.prompt("work");
	expect(faux.state.callCount).toBe(4);
	expect(timeline).toEqual(["retry:1", "end:1:true", "tool", "retry:1", "end:1:true"]);
});

it("waits longer after every failed automatic compaction instead of paying for one per request", async () => {
	const answers = 26;
	let requests = 0;
	const { runtime, faux } = await fixture([], {
		models: [{ id: "small", contextWindow: 2400 }],
		folding: false,
		settings: { compaction, retry: { enabled: false } },
	});
	const step = (context: { messages: readonly unknown[] }) => {
		if (JSON.stringify(context.messages).includes("<conversation>"))
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary rejected" });
		requests++;
		return requests < answers
			? fauxAssistantMessage([fauxToolCall("ls", { limit: requests })])
			: fauxAssistantMessage("finished");
	};
	faux.setResponses(Array.from({ length: 80 }, () => step));
	const failures: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		if (event.type === "compaction_end" && event.errorMessage) failures.push(event);
	});
	await runtime.prompt("long request ".repeat(900));
	expect(requests).toBe(answers);
	expect(failures.length).toBeGreaterThan(1);
	expect(failures.length).toBeLessThanOrEqual(3);

	// A user can still compact immediately, including while automatic requests are waiting.
	faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("manual checkpoint")));
	expect((await runtime.compact()).summary).toContain("manual checkpoint");
});

it("gives a tool call without an id one id for the message, its events and its result", async () => {
	const { runtime, session, payloads } = await fixture(
		[
			fauxAssistantMessage([
				fauxToolCall("ls", { path: "." }, { id: "" }),
				fauxToolCall("ls", { path: "." }, { id: "" }),
			]),
			fauxAssistantMessage("done"),
		],
		{ payload: true },
	);
	const started: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "tool_execution_start") started.push(event.toolCallId);
	});
	await runtime.prompt("work");
	const messages = session.getBranch().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	const calls = messages.flatMap((message) =>
		message.role === "assistant" ? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])) : [],
	);
	expect(calls).toHaveLength(2);
	expect(new Set(calls).size).toBe(2);
	expect(calls.every((id) => /^[\w-]{1,40}$/.test(id))).toBe(true);
	expect(started).toEqual(calls);
	expect(messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : []))).toEqual(calls);
	expect(payloads).toHaveLength(2);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});
