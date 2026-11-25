import { readFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../src/core/index.ts";
import { defineTool } from "../../src/extensions/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

const echo = defineTool({
	name: "echo",
	label: "Echo",
	description: "Echo a string",
	parameters: Type.Object({ text: Type.String() }),
	async execute(id, { text }, signal, update) {
		signal?.throwIfAborted();
		const result = { content: [{ type: "text" as const, text }], details: { text, id } };
		update?.(result);
		return result;
	},
});

it("publishes the documented tool turn events and uses a byte-stable system and tool loadout", async () => {
	const events: string[] = [];
	const extensionEvents: string[] = [];

	const { runtime, payloads } = await fixture(
		[fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }, { id: "call" })), fauxAssistantMessage("done")],
		{
			extensions: [
				(pi) => {
					pi.registerTool(echo);
					const record = ({ type }: { type: string }) => {
						extensionEvents.push(type);
					};
					pi.on("agent_start", record);
					pi.on("turn_start", record);
					pi.on("message_start", record);
					pi.on("message_update", record);
					pi.on("message_end", record);
					pi.on("tool_execution_start", record);
					pi.on("tool_call", record);
					pi.on("tool_execution_update", record);
					pi.on("tool_result", record);
					pi.on("tool_execution_end", record);
					pi.on("turn_end", record);
					pi.on("agent_end", record);
					pi.on("agent_before_settle", record);
					pi.on("agent_settled", record);
				},
			],
			payload: true,
		},
	);
	runtime.subscribe((event) => {
		events.push(event.type);
	});
	await runtime.prompt("start");
	expect(events.filter((type) => type !== "message_update")).toEqual([
		"agent_start",
		"turn_start",
		"message_start",
		"message_end",
		"message_start",
		"message_end",
		"message_start",
		"message_end",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
		"message_start",
		"message_end",
		"turn_end",
		"turn_start",
		"message_start",
		"message_end",
		"turn_end",
		"agent_end",
		"agent_settled",
	]);
	expect(extensionEvents.filter((type) => type !== "message_update")).toEqual([
		"agent_start",
		"turn_start",
		"message_start",
		"message_end",
		"message_start",
		"message_end",
		"message_start",
		"message_end",
		"tool_execution_start",
		"tool_call",
		"tool_execution_update",
		"tool_result",
		"tool_execution_end",
		"message_start",
		"message_end",
		"turn_end",
		"turn_start",
		"message_start",
		"message_end",
		"turn_end",
		"agent_end",
		"agent_before_settle",
		"agent_settled",
	]);
	expect(payloads).toHaveLength(2);
	expect(JSON.stringify(payloads[0]?.[0])).toBe(JSON.stringify(payloads[1]?.[0]));
	expect(getCurrentTools(required(payloads[0])).map(({ name }) => name)).toEqual([
		"read",
		"bash",
		"edit",
		"write",
		"context_fold",
		"echo",
	]);
});

it("CORE-01 settles when the request planner rejects and accepts the next prompt", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("ok")], {
		prepareRequest: vi.fn().mockRejectedValueOnce(new Error("planning failed")).mockResolvedValue(undefined),
	});
	const settled = vi.fn();
	runtime.subscribe((event) => {
		if (event.type === "agent_settled") settled();
	});
	await expect(runtime.prompt("first")).rejects.toThrow("planning failed");
	await runtime.waitForIdle();
	await runtime.prompt("second");
	expect(settled).toHaveBeenCalledTimes(2);
});

it("CORE-02 finalizes an aborted tool and retains steering for a later run", async () => {
	const started = deferred();
	const { runtime, faux } = await fixture([fauxAssistantMessage(fauxToolCall("echo", { text: "go" }))], {
		customTools: [
			{
				...echo,
				async execute(id, args, signal, update, context) {
					started.resolve();
					await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
					return echo.execute(id, args, undefined, update, context);
				},
			},
		],
	});
	const run = runtime.prompt("work");
	await started.promise;
	await runtime.steer("retained");
	await runtime.abort();
	await run;
	expect(faux.state.callCount).toBe(1);
	expect(runtime.getSteeringMessages()).toEqual(["retained"]);
	expect(runtime.messages.filter(({ role }) => role === "toolResult")).toHaveLength(1);
});

it("commits interrupted tool output and sends it with the next request", async () => {
	const output = [{ type: "text", text: "start\n\nCommand aborted" }];
	const ended = vi.fn();
	const afterTool = vi.fn();
	const started = deferred();
	const { runtime, session, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("echo", { text: "start" }, { id: "interrupted" })),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			persist: true,
			extensions: [
				(pi) => {
					pi.on("tool_result", afterTool);
					pi.on("tool_execution_end", ended);
					pi.registerTool({
						...echo,
						async execute(id, args, signal, update, context) {
							if (!signal) throw new Error("Expected a tool signal");
							await echo.execute(id, args, signal, update, context);
							started.resolve();
							await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
							throw new Error("start\n\nCommand aborted");
						},
					});
				},
			],
		},
	);
	const run = runtime.prompt("work");
	await started.promise;
	await runtime.abort();
	await run;
	const result = { content: output, details: { aborted: true }, isError: true };
	expect(runtime.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "interrupted", ...result });
	const journal = await readFile(required(session.getSessionFile()), "utf8");
	expect(journal).toContain(JSON.stringify(output));
	expect(journal).toContain('"details":{"aborted":true}');
	expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result }), expect.anything());
	expect(afterTool).not.toHaveBeenCalled();
	await runtime.prompt("continue");
	expect(payloads[1]).toContainEqual(expect.objectContaining({ role: "toolResult", content: output, isError: true }));
});

it("CORE-03 clears a reserved message while finalization is paused", async () => {
	const streaming = deferred();
	const respond = deferred();
	const reserving = deferred();
	const finish = deferred();
	const { runtime, payloads } = await fixture(
		[
			async () => {
				streaming.resolve();
				await respond.promise;
				return fauxAssistantMessage("first");
			},
		],
		{
			payload: true,
			extensions: [
				(pi) => {
					pi.on("message_end", async ({ message }) => {
						if (message.role === "user" && text(message) === "queued") {
							reserving.resolve();
							await finish.promise;
						}
					});
				},
			],
		},
	);
	const run = runtime.prompt("work");
	await streaming.promise;
	await runtime.steer("queued");
	respond.resolve();
	await reserving.promise;
	expect(runtime.clearQueue()).toEqual({ steering: [{ text: "queued", images: [] }], followUp: [] });
	finish.resolve();
	await run;
	expect(payloads).toHaveLength(1);
	expect(runtime.messages.some((message) => message.role === "user" && text(message) === "queued")).toBe(false);
});

it("CORE-04 clears real work synchronously from a queue update", async () => {
	const { runtime } = await fixture();
	const discarded: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "queue_changed" && event.change.type === "enqueue")
			discarded.push(...runtime.clearQueue().steering.map(({ text }) => text));
	});
	await runtime.steer("same text");
	expect(discarded).toEqual(["same text"]);
	expect(runtime.pendingMessageCount).toBe(0);
});

it("CORE-05 allocates cancellation and wait ownership during input preflight", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, faux } = await fixture([], {
		extensions: [
			(pi) => {
				pi.on("input", async () => {
					entered.resolve();
					await release.promise;
				});
			},
		],
	});
	const run = runtime.prompt("blocked");
	await entered.promise;
	expect(runtime.phase).toBe("preflight");
	expect(runtime.runId).toBeDefined();
	const onIdle = vi.fn();
	const abort = runtime.abort().then(onIdle);
	await Promise.resolve();
	expect(onIdle).not.toHaveBeenCalled();
	release.resolve();
	await Promise.all([run, abort]);
	expect(faux.state.callCount).toBe(0);
	expect(runtime.messages).toEqual([]);
	expect(runtime.phase).toBe("idle");
});

it("CORE-06 exposes finalized replacements only after the message exists on disk", async () => {
	const readbacks: Promise<string>[] = [];
	const { runtime } = await fixture([fauxAssistantMessage("answer")], {
		persist: true,
		extensions: [
			(pi) => {
				pi.on("message_end", ({ message }) => {
					if (message.role === "user") return { message: { ...message, content: "replacement" } };
				});
			},
		],
	});
	const failures: unknown[] = [];
	runtime.subscribe((event) => {
		if (event.type === "observer_error") failures.push(event.error);
		if (event.type === "message_end" && event.message.role === "user") {
			expect(text(event.message)).toBe("replacement");
			expect(runtime.messages.some((message) => message.role === "user" && message === event.message)).toBe(true);
			readbacks.push(readFile(required(runtime.sessionFile), "utf8"));
			throw new Error("observer failed");
		}
	});
	await runtime.prompt("before replacement");
	expect(await Promise.all(readbacks)).toEqual([expect.stringContaining("replacement")]);
	expect(failures).toEqual([new Error("observer failed")]);
});

it("CORE-07 lets a settled listener await idle and start the next prompt", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	const next = deferred();
	const off = runtime.subscribe(async (event) => {
		if (event.type !== "agent_settled") return;
		off();
		expect(runtime.isIdle).toBe(true);
		await runtime.waitForIdle();
		await runtime.prompt("next");
		next.resolve();
	});
	await runtime.prompt("first");
	await next.promise;
	expect(runtime.messages.filter(({ role }) => role === "assistant")).toHaveLength(2);
});

it("CORE-08 joins parallel tools even when a progress observer rejects", async () => {
	const { runtime } = await fixture(
		[
			fauxAssistantMessage([fauxToolCall("echo", { text: "a" }), fauxToolCall("echo", { text: "b" })]),
			fauxAssistantMessage("done"),
		],
		{ customTools: [echo] },
	);
	const failures: unknown[] = [];
	runtime.subscribe(async (event) => {
		if (event.type === "tool_execution_update") throw new Error("progress failure");
		if (event.type === "observer_error") failures.push(event.error);
	});
	await runtime.prompt("tools");
	expect(runtime.messages.filter(({ role }) => role === "toolResult")).toHaveLength(2);
	expect(failures).toHaveLength(2);
});

it("CORE-25 streams deltas while a listener is still awaiting", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("many separate stream updates")]);
	const release = deferred();
	let updates = 0;
	runtime.subscribe(async (event) => {
		if (event.type === "message_update") {
			updates++;
			await release.promise;
		}
	});
	await runtime.prompt("stream");
	release.resolve();
	expect(updates).toBeGreaterThan(1);
});

it("CORE-28 applies a next-request model, thinking level and conversation override together", async () => {
	const routed: unknown[] = [];
	const { runtime, models } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("echo", { text: "a" })),
			(ctx, opts, state, model) => {
				routed.push([model.id, opts?.reasoning, text(ctx.messages.at(-1)), state.callCount]);
				return fauxAssistantMessage("done");
			},
		],
		{
			models: [{ id: "first" }, { id: "second", reasoning: true }],
			customTools: [echo],
			prepareRequest: ({ requestIndex }) =>
				requestIndex === 1
					? {
							model: required(models.getModel("runtime-test", "second")),
							thinkingLevel: "high",
							messages: [{ role: "user", content: "overlay", timestamp: 1 }],
						}
					: undefined,
		},
	);
	await runtime.prompt("original");
	expect(routed).toEqual([["second", "high", "overlay", 2]]);
	expect(runtime.model?.id).toBe("first");
});

it("delivers steering between turns and follow-up after the tool exchange", async () => {
	const reached = deferred();
	const respond = deferred();
	const { runtime, payloads } = await fixture(
		[
			async () => {
				reached.resolve();
				await respond.promise;
				return fauxAssistantMessage(fauxToolCall("echo", { text: "a" }));
			},
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed"),
		],
		{ customTools: [echo], payload: true },
	);
	const run = runtime.prompt("first");
	await reached.promise;
	await runtime.followUp("follow");
	await runtime.steer("steer");
	respond.resolve();
	await run;
	expect(payloads.map((messages) => text(messages.at(-1)))).toEqual(["first", "steer", "follow"]);
	expect(runtime.pendingMessageCount).toBe(0);
});

it("aborts a streaming response without claiming queued input", async () => {
	const { runtime, faux } = await fixture([fauxAssistantMessage("a long response ".repeat(200))], {
		tokensPerSecond: 1000,
	});
	const started = deferred();
	const seen: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		seen.push(event);
		if (event.type === "message_update") started.resolve();
	});
	const run = runtime.prompt("start");
	await started.promise;
	await runtime.steer("later");
	await runtime.abort();
	await run;
	expect(faux.state.callCount).toBe(1);
	expect(runtime.getSteeringMessages()).toEqual(["later"]);
	expect(seen.at(-1)).toMatchObject({ type: "agent_settled", aborted: true });
});

it("keeps the original queue identity and position when the first reserved write is rejected", async () => {
	const reached = deferred();
	const reply = deferred();
	const { runtime, session } = await fixture([
		async () => {
			reached.resolve();
			await reply.promise;
			return fauxAssistantMessage("answer");
		},
	]);
	const append = session.appendMessage.bind(session);
	const ids: number[] = [];
	runtime.subscribe((event) => {
		if (event.type === "queue_changed" && event.change.type === "enqueue") ids.push(event.change.id);
	});
	vi.spyOn(session, "appendMessage").mockImplementation((message) =>
		message.role === "user" && text(message) === "first queued"
			? Promise.reject(new Error("write was refused"))
			: append(message),
	);
	const run = runtime.prompt("start");
	const failedRun = expect(run).rejects.toThrow("write was refused");
	await reached.promise;
	await runtime.steer("first queued");
	await runtime.steer("second queued");
	reply.resolve();
	await failedRun;
	expect(runtime.getSteeringMessages()).toEqual(["first queued", "second queued"]);
	expect(ids).toHaveLength(2);
});

it("scopes virtual request credentials to the selected provider and carries the route state forward", async () => {
	const { fauxProvider } = await import("@earendil-works/pi-ai");
	const destination = fauxProvider({ provider: "destination", models: [{ id: "physical", maxTokens: 77 }] });
	const seen: unknown[] = [];
	const record =
		(message: string): Parameters<typeof destination.setResponses>[0][number] =>
		(context, options, state, model) => {
			if (!context.messages.length || state.callCount < 1) throw new Error("Expected an active request");
			seen.push({
				apiKey: options?.apiKey,
				headers: options?.headers,
				maxTokens: options?.maxTokens,
				baseUrl: model.baseUrl,
			});
			return fauxAssistantMessage(message);
		};
	destination.setResponses([record("one"), record("two")]);
	const { runtime, models, model } = await fixture([], {
		streamOptions: {
			apiKey: "synthetic-secret",
			headers: { "x-private": "synthetic-header" },
			baseUrl: "https://source.invalid",
			maxTokens: 24000,
		},
	});
	const states: unknown[] = [];
	models.registerProvider(destination.provider);
	models.registerVirtualModel({
		provider: model.provider,
		id: "virtual",
		name: "Virtual",
		route: ({ state }) => {
			states.push(state);
			return {
				model: destination.getModel(),
				thinkingLevel: "off",
				state: (typeof state === "number" ? state : 0) + 1,
			};
		},
	});
	await runtime.setModel(required(models.getModel(model.provider, "virtual")));
	await runtime.prompt("first");
	await runtime.prompt("second");
	expect(states).toEqual([undefined, 1]);
	expect(seen).toHaveLength(2);
	for (const request of seen) {
		expect(request).toMatchObject({ apiKey: undefined, maxTokens: 77 });
		expect(request).not.toMatchObject({ headers: { "x-private": "synthetic-header" } });
		expect(request).not.toMatchObject({ baseUrl: "https://source.invalid" });
	}
});
