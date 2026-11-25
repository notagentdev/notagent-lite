import type { AgentEvent, AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type Context,
	createAssistantMessageEventStream,
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Message,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { type ExecutableTool, type InputMode, InputQueue, type RunHost, runLoop } from "../../src/agent/index.ts";

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function result(text: string): AgentToolResult {
	return { content: [{ type: "text", text }], details: undefined };
}

function tool(
	name: string,
	execute: ExecutableTool["execute"],
	executionMode?: ExecutableTool["executionMode"],
): ExecutableTool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
		execute,
		executionMode,
	};
}

function call(name: string, id = name, args = { count: 1 }) {
	return fauxToolCall(name, args, { id });
}

function expectBalancedTurns(events: AgentEvent[]): void {
	let open = false;
	let messageOpen = false;
	for (const { type } of events) {
		if (type === "turn_start") {
			expect(open, "a turn cannot start while another is open").toBe(false);
			open = true;
		} else if (type === "turn_end") {
			expect(messageOpen, "a message must end before its turn").toBe(false);
			expect(open, "a turn must start before it ends").toBe(true);
			open = false;
		} else if (type === "message_start" || type === "message_update" || type === "message_end") {
			expect(open, "messages must be announced inside a turn").toBe(true);
			expect(messageOpen).toBe(type !== "message_start");
			messageOpen = type !== "message_end";
		} else if (type === "agent_end") {
			expect(open, "a turn must end before the run settles").toBe(false);
		}
	}
	expect(open).toBe(false);
}

function setup(responses: FauxResponseStep[], tools: ExecutableTool[] = [], settings: { inputMode?: InputMode } = {}) {
	const faux = fauxProvider({
		models: [{ id: "fast" }, { id: "thinker", reasoning: true }],
	});
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const signal = new AbortController();
	const queue = new InputQueue();
	const transcript: Message[] = [user("existing prompt")];
	const events: AgentEvent[] = [];
	const observerErrors: unknown[] = [];
	const timer = Promise.withResolvers<() => void>();
	const cancelTimer = vi.fn();
	const scheduleTimer = vi.fn<NonNullable<RunHost["scheduleTimer"]>>((expire) => {
		timer.resolve(expire);
		return cancelTimer;
	});
	const prepareRequest = vi.fn<RunHost["prepareRequest"]>(() => ({
		model: faux.getModel(),
		context: { messages: transcript.slice(), tools },
		thinkingLevel: "off",
		options: {},
	}));
	const commit = vi.fn((message: AgentMessage) => {
		if (
			message.role === "assistant" ||
			message.role === "toolResult" ||
			message.role === "user" ||
			message.role === "system"
		) {
			transcript.push(message);
		}
		return message;
	});
	const host = {
		prepareRequest,
		stream: vi.fn<RunHost["stream"]>((model, context, options) => models.streamSimple(model, context, options)),
		scheduleTimer,
		commit,
		resolveTool: (name) => tools.find((candidate) => candidate.name === name),
		reserveInput: vi.fn<RunHost["reserveInput"]>((kind) => queue.reserve(kind, settings.inputMode ?? "all")),
		commitInput: vi.fn<RunHost["commitInput"]>((reservation, id, cancellation) => {
			if (cancellation.aborted) return undefined;
			const item = queue.commit(reservation, id);
			return item ? commit(item.message) : undefined;
		}),
		releaseInput: (reservation) => queue.release(reservation),
		emit: (event) => {
			events.push(event);
		},
		reportObserverError: (error) => {
			observerErrors.push(error);
		},
	} satisfies RunHost;
	const run = async (overrides: Partial<RunHost> = {}) => {
		const outcome = await runLoop(
			{
				...host,
				...overrides,
				emit: (event) => {
					host.emit(event);
					return overrides.emit?.(event);
				},
			},
			signal.signal,
		);
		expectBalancedTurns(events);
		return outcome;
	};
	return { host, faux, signal, queue, transcript, events, observerErrors, timer, cancelTimer, run };
}

function stop(text = "done") {
	return fauxAssistantMessage(text);
}

function toolTurn(...calls: ReturnType<typeof call>[]) {
	return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

function toolMessages(messages: AgentMessage[]) {
	return messages.filter((message) => message.role === "toolResult");
}

describe("runLoop", () => {
	it.each(["prepareRequest", "stream"] as const)(
		"CORE-01 settles when %s rejects and emits one agent_end",
		async (port) => {
			const { run, host, events } = setup([stop()]);
			const failure = new Error(port);
			host[port].mockRejectedValueOnce(failure);
			expect(await run()).toEqual({ status: "failed", messages: [], error: failure });
			expect(events.map(({ type }) => type)).toEqual(["agent_start", "agent_end"]);
		},
	);

	it("CORE-01 settles when a provider closes a stream without a final response", async () => {
		const { run, host, events } = setup([]);
		const stream = createAssistantMessageEventStream();
		stream.end();
		host.stream.mockReturnValueOnce(stream);
		expect(await run()).toMatchObject({
			status: "failed",
			error: new Error("Provider stream closed without a final message"),
		});
		expect(events.at(-1)?.type).toBe("agent_end");
	});

	it("A provider failure after message_start closes the started message exactly once", async () => {
		const { run, host, events } = setup([]);
		const stream = createAssistantMessageEventStream();
		const latest = fauxAssistantMessage("latest text", { stopReason: "pending" });
		stream.push({ type: "start", partial: fauxAssistantMessage("first text", { stopReason: "pending" }) });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "latest text", partial: latest });
		stream.end();
		host.stream.mockReturnValueOnce(stream);

		const outcome = await run();
		expect(outcome).toMatchObject({
			status: "error",
			message: {
				content: latest.content,
				stopReason: "error",
				errorMessage: "Provider stream closed without a final message",
			},
		});
		expect(host.commit).toHaveBeenCalledWith(outcome.messages[0]);
		expect(outcome.messages).toHaveLength(1);
		expect(events.map(({ type }) => type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_update",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		expect(events.find(({ type }) => type === "message_end")).toMatchObject({ message: outcome.messages[0] });
	});

	it("Closes a started assistant when the journal commit fails", async () => {
		const { run, events } = setup([stop()]);
		const failure = new Error("assistant append failed");
		expect(await run({ commit: () => Promise.reject(failure) })).toEqual({
			status: "failed",
			error: failure,
			messages: [],
		});
		expect(events.filter(({ type }) => type === "message_end")).toEqual([
			expect.objectContaining({
				uncommitted: true,
				message: expect.objectContaining({ stopReason: "error", errorMessage: failure.message }),
			}),
		]);
	});

	it("returns a host failure and only durably committed messages when a result commit rejects", async () => {
		const { run, host, events, faux } = setup(
			[toolTurn(call("echo")), stop()],
			[tool("echo", async () => result("written by the tool"))],
		);
		const failure = new Error("commit failed");
		const outcome = await run({
			commit: (message) => {
				if (message.role === "toolResult") return Promise.reject(failure);
				return host.commit(message);
			},
		});
		expect(outcome).toMatchObject({ status: "failed", error: failure, messages: [{ role: "assistant" }] });
		expect(events.some((event) => event.type === "message_end" && event.message.role === "toolResult")).toBe(false);
		expect(events.at(-1)?.type).toBe("agent_end");
		expect(faux.state.callCount).toBe(1);
	});

	it("accepts a provider final result supplied by end(message) without terminal events", async () => {
		const { run, host, events } = setup([]);
		const stream = createAssistantMessageEventStream();
		stream.end(stop());
		host.stream.mockReturnValueOnce(stream);
		expect(await run()).toMatchObject({
			status: "completed",
			messages: [{ role: "assistant" }],
		});
		expect(events.map(({ type }) => type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	it("delivers the pi lifecycle in order and runs turn policy after durable commits", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async (id, args, signal, update) => {
			update?.(result("partial"));
			return result("final");
		});
		const { run, events, transcript } = setup([toolTurn(call("echo")), stop()], [tool("echo", execute)]);
		const finishTurn = vi.fn<NonNullable<RunHost["finishTurn"]>>(({ message, toolResults }) => {
			expect(transcript).toContain(message);
			for (const toolResult of toolResults) expect(transcript).toContain(toolResult);
			expect(events.at(-1)?.type).toBe("message_end");
			return undefined;
		});
		expect((await run({ finishTurn })).status).toBe("completed");
		expect(finishTurn).toHaveBeenCalledTimes(2);
		expect(events.map(({ type }) => type).filter((type) => type !== "message_update")).toEqual([
			"agent_start",
			"turn_start",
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
		]);
	});

	it("delivers steering queued during tools before follow-up, one message per turn", async () => {
		const { run, host, queue, transcript } = setup(
			[toolTurn(call("echo")), stop("after first"), stop("after second"), stop("after follow-up")],
			[
				tool("echo", async () => {
					queue.enqueue("steer", user("first"));
					queue.enqueue("steer", user("second"));
					return result("tool result");
				}),
			],
			{ inputMode: "one-at-a-time" },
		);
		queue.enqueue("followUp", user("follow-up"));
		expect((await run()).status).toBe("completed");
		expect(host.reserveInput.mock.calls.map(([kind]) => kind)).toEqual([
			"steer",
			"steer",
			"steer",
			"followUp",
			"steer",
			"followUp",
		]);
		expect(transcript.map((message) => (message.role === "user" ? message.content : message.role))).toEqual([
			"existing prompt",
			"assistant",
			"toolResult",
			"first",
			"assistant",
			"second",
			"assistant",
			"follow-up",
			"assistant",
		]);
		expect(queue.snapshot()).toEqual([]);
	});

	it("holds follow-up input until tool continuations finish", async () => {
		const { run, queue } = setup(
			[toolTurn(call("echo")), stop("done with tools"), stop()],
			[tool("echo", async () => result("tool result"))],
		);
		queue.enqueue("followUp", user("later"));
		const outcome = await run();
		expect(outcome.messages.map(({ role }) => role)).toEqual([
			"assistant",
			"toolResult",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("admits an all-mode batch before preparing its next request", async () => {
		const { run, host, queue, faux } = setup([stop(), stop()]);
		const first = queue.enqueue("steer", user("first"));
		const second = queue.enqueue("steer", user("second"));
		const outcome = await run();
		expect(outcome.status).toBe("completed");
		expect(outcome.messages.slice(1, 3)).toEqual([first.message, second.message]);
		expect(host.stream.mock.calls[1]?.[1].messages.slice(-2)).toEqual([first.message, second.message]);
		expect(faux.state.callCount).toBe(2);
	});

	it("CORE-03 skips a cleared reservation before admission without dispatching another request", async () => {
		const { run, host, queue, faux, events } = setup([stop()]);
		const queued = queue.enqueue("steer", user("clear before admission"));
		let cleared: ReturnType<typeof queue.clear> = [];
		host.reserveInput.mockImplementationOnce((kind) => {
			const reservation = queue.reserve(kind, "all");
			cleared = queue.clear();
			return reservation;
		});
		const outcome = await run();
		expect(outcome.status).toBe("completed");
		expect(cleared).toEqual([{ ...queued, state: "cancelled" }]);
		expect(outcome.messages.map(({ role }) => role)).toEqual(["assistant"]);
		expect(faux.state.callCount).toBe(1);
		expect(events.filter(({ type }) => type === "turn_start")).toHaveLength(1);
	});

	it("prepares parallel calls serially, executes them concurrently, and commits results in source order", async () => {
		const gate = Promise.withResolvers<void>();
		const trace: string[] = [];
		const { run, events } = setup(
			[toolTurn(call("echo", "first"), call("echo", "second")), stop()],
			[
				tool("echo", async (id) => {
					trace.push(`execute:${id}`);
					if (id === "first") await gate.promise;
					else gate.resolve();
					return result(id);
				}),
			],
		);
		const outcome = await run({
			beforeToolCall: async ({ toolCall }) => {
				trace.push(`before:${toolCall.id}`);
				await Promise.resolve();
				trace.push(`ready:${toolCall.id}`);
				return undefined;
			},
		});
		expect(trace).toEqual([
			"before:first",
			"ready:first",
			"before:second",
			"ready:second",
			"execute:first",
			"execute:second",
		]);
		expect(events.flatMap((event) => (event.type === "tool_execution_end" ? [event.toolCallId] : []))).toEqual([
			"second",
			"first",
		]);
		expect(toolMessages(outcome.messages).map(({ toolCallId }) => toolCallId)).toEqual(["first", "second"]);
	});

	it.each(["default mode", "per-tool override"])(
		"executes the entire batch sequentially when selected by %s",
		async (mode) => {
			const trace: string[] = [];
			const execute = vi.fn<ExecutableTool["execute"]>(async (id) => {
				trace.push(`start:${id}`);
				await Promise.resolve();
				trace.push(`finish:${id}`);
				return result(id);
			});
			const { run, events } = setup(
				[toolTurn(call("a"), call("b")), stop()],
				[tool("a", execute), tool("b", execute, mode === "per-tool override" ? "sequential" : undefined)],
			);
			const outcome = await run({
				toolExecution: mode === "default mode" ? "sequential" : "parallel",
				beforeToolCall: ({ toolCall }) => {
					trace.push(`prepare:${toolCall.id}`);
					return undefined;
				},
			});
			expect(outcome.status).toBe("completed");
			expect(trace).toEqual(["prepare:a", "start:a", "finish:a", "prepare:b", "start:b", "finish:b"]);
			const firstResult = events.findIndex(
				(event) => event.type === "message_end" && event.message.role === "toolResult",
			);
			const secondStart = events.findIndex(
				(event) => event.type === "tool_execution_start" && event.toolCallId === "b",
			);
			expect(firstResult).toBeLessThan(secondStart);
		},
	);

	it("rejects unknown, invalid, and truncated calls without running their policy hooks or tools", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async () => result("never"));
		const beforeToolCall = vi.fn<NonNullable<RunHost["beforeToolCall"]>>();
		const afterToolCall = vi.fn<NonNullable<RunHost["afterToolCall"]>>();
		const { run } = setup(
			[
				toolTurn(call("missing"), fauxToolCall("echo", { count: "invalid" }, { id: "invalid" })),
				fauxAssistantMessage(call("echo", "truncated"), { stopReason: "length" }),
				stop(),
			],
			[tool("echo", execute)],
		);
		const outcome = await run({ beforeToolCall, afterToolCall });
		expect(outcome.status).toBe("completed");
		expect(toolMessages(outcome.messages)).toEqual([
			expect.objectContaining({
				toolCallId: "missing",
				isError: true,
				content: [expect.objectContaining({ text: expect.stringMatching(/not found/) })],
			}),
			expect.objectContaining({
				toolCallId: "invalid",
				isError: true,
				content: [expect.objectContaining({ text: expect.stringMatching(/count/) })],
			}),
			expect.objectContaining({
				toolCallId: "truncated",
				isError: true,
				content: [expect.objectContaining({ text: expect.stringMatching(/truncated/) })],
			}),
		]);
		expect(execute).not.toHaveBeenCalled();
		expect(beforeToolCall).not.toHaveBeenCalled();
		expect(afterToolCall).not.toHaveBeenCalled();
	});

	it("passes prepared and validated arguments through policy and applies after-tool overrides field by field", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async () => ({
			...result("original"),
			isError: true,
			details: { original: true },
			structuredContent: { original: true },
		}));
		const echo = { ...tool("echo", execute), prepareArguments: () => ({ count: "2" }) };
		const { run, signal, events } = setup([toolTurn(call("echo"))], [echo]);
		const outcome = await run({
			beforeToolCall: ({ args }) => {
				expect(args).toEqual({ count: 2 });
				if (typeof args === "object" && args !== null) Object.assign(args, { count: 3 });
				return undefined;
			},
			afterToolCall: ({ args, result: original, isError }) => {
				expect(args).toEqual({ count: 3 });
				expect(isError).toBe(true);
				expect(original.structuredContent).toEqual({ original: true });
				return { content: result("replacement").content, details: null, isError: false, terminate: true };
			},
		});
		expect(outcome.status).toBe("completed");
		expect(execute).toHaveBeenCalledWith("echo", { count: 3 }, signal.signal, expect.any(Function));
		expect(toolMessages(outcome.messages)[0]).toMatchObject({
			content: result("replacement").content,
			details: null,
			isError: false,
		});
		const executionEnd = events.find((event) => event.type === "tool_execution_end");
		expect(executionEnd?.result.structuredContent).toBeUndefined();
	});

	it("lets an after-tool override clear a field by naming it, and keeps every field it does not name", async () => {
		const usage = fauxAssistantMessage("usage source").usage;
		const execute = vi.fn<ExecutableTool["execute"]>(async () => ({
			...result("original"),
			details: { original: true },
			structuredContent: { original: true },
			usage,
		}));
		const { run, events } = setup([toolTurn(call("echo"))], [tool("echo", execute)]);
		const outcome = await run({
			afterToolCall: () => ({ details: undefined, usage: undefined, structuredContent: null, terminate: true }),
		});
		expect(outcome.status).toBe("completed");
		const message = toolMessages(outcome.messages)[0];
		expect(message?.content).toEqual(result("original").content);
		expect(message?.details).toBeUndefined();
		expect(message?.usage).toBeUndefined();
		const executionEnd = events.find((event) => event.type === "tool_execution_end");
		expect(executionEnd?.result.structuredContent).toBeNull();
	});

	it("records policy exceptions as error results and only applies after-tool policy to executed calls", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async () => result("executed"));
		const { run } = setup([toolTurn(call("echo", "before"), call("echo", "after")), stop()], [tool("echo", execute)]);
		const afterToolCall = vi.fn<NonNullable<RunHost["afterToolCall"]>>().mockRejectedValue(new Error("after failed"));
		const outcome = await run({
			beforeToolCall: ({ toolCall }) => {
				if (toolCall.id === "before") throw new Error("before failed");
				return undefined;
			},
			afterToolCall,
		});
		expect(outcome.status).toBe("completed");
		expect(execute).toHaveBeenCalledTimes(1);
		expect(afterToolCall).toHaveBeenCalledTimes(1);
		expect(toolMessages(outcome.messages).map(({ isError, content }) => ({ isError, content }))).toEqual([
			{ isError: true, content: result("before failed").content },
			{ isError: true, content: result("after failed").content },
		]);
	});

	it("uses the host clock for tool timestamps and measures duration before the after-tool hook", async () => {
		const { run, events } = setup(
			[toolTurn(call("echo"))],
			[tool("echo", async () => ({ ...result("done"), terminate: true }))],
		);
		const monotonicNow = vi.fn().mockReturnValueOnce(5).mockReturnValueOnce(12);
		const afterToolCall: RunHost["afterToolCall"] = () => {
			expect(monotonicNow).toHaveBeenCalledTimes(2);
			return undefined;
		};
		const outcome = await run({ clock: { now: () => 123, monotonicNow }, afterToolCall });
		expect(outcome.status).toBe("completed");
		expect(toolMessages(outcome.messages)[0]).toMatchObject({ timestamp: 123, durationMs: 7 });
		expect(events.find((event) => event.type === "tool_execution_end")).toMatchObject({ durationMs: 7 });
	});

	it("allows after-tool policy to handle a thrown tool and preserve explicitly null structured content", async () => {
		const error = new Error("tool threw");
		const { run, events } = setup(
			[toolTurn(call("echo"))],
			[
				tool("echo", async () => {
					throw error;
				}),
			],
		);
		const outcome = await run({
			afterToolCall: ({ isError, result: executed }) => {
				expect(isError).toBe(true);
				expect(executed.content).toEqual(result(error.message).content);
				return { structuredContent: null, terminate: true };
			},
		});
		expect(outcome.status).toBe("completed");
		expect(events.find((event) => event.type === "tool_execution_end")?.result.structuredContent).toBeNull();
	});

	it.each([true, false])(
		"only terminates the default continuation when all results request termination (%s)",
		async (allTerminate) => {
			const { run, faux } = setup(
				[toolTurn(call("allowed"), call("blocked")), stop()],
				[
					tool("allowed", async () => ({ ...result("allowed"), terminate: allTerminate })),
					tool("blocked", async () => {
						throw new Error("must not execute");
					}),
				],
			);
			const outcome = await run({
				beforeToolCall: ({ toolCall }) =>
					toolCall.name === "blocked" ? { block: true, reason: "denied", terminate: true } : undefined,
			});
			expect(outcome.status).toBe("completed");
			expect(toolMessages(outcome.messages)[1]).toMatchObject({ content: result("denied").content, isError: true });
			expect(faux.state.callCount).toBe(allTerminate ? 1 : 2);
		},
	);

	it("Returns an ordinary tool denial to the model even beside a terminating result", async () => {
		const blocked = vi.fn<ExecutableTool["execute"]>();
		const { run, host, faux } = setup(
			[toolTurn(call("allowed"), call("blocked")), stop()],
			[tool("allowed", async () => ({ ...result("allowed"), terminate: true })), tool("blocked", blocked)],
		);
		expect(
			(
				await run({
					beforeToolCall: ({ toolCall }) =>
						toolCall.name === "blocked" ? { block: true, reason: "denied" } : undefined,
				})
			).status,
		).toBe("completed");
		expect(blocked).not.toHaveBeenCalled();
		expect(faux.state.callCount).toBe(2);
		expect(host.stream.mock.calls[1]?.[1].messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				toolCallId: "blocked",
				isError: true,
				content: result("denied").content,
			}),
		);
	});

	it("honors finishTurn continue and end decisions without fetching input after end", async () => {
		const { run, host, faux } = setup(
			[stop("continue"), toolTurn(call("echo")), stop()],
			[tool("echo", async () => result("echo"))],
		);
		const finishTurn = vi
			.fn<NonNullable<RunHost["finishTurn"]>>()
			.mockReturnValueOnce("continue")
			.mockReturnValueOnce("end");
		const outcome = await run({ finishTurn });
		expect(outcome.status).toBe("completed");
		expect(faux.state.callCount).toBe(2);
		expect(host.reserveInput.mock.calls).toEqual([["steer"], ["followUp"]]);
	});

	it("CORE-05 settles an already cancelled run without beginning request preflight", async () => {
		const { run, host, signal, events } = setup([stop()]);
		signal.abort();
		expect(await run()).toEqual({ status: "aborted", messages: [] });
		expect(host.prepareRequest).not.toHaveBeenCalled();
		expect(host.stream).not.toHaveBeenCalled();
		expect(host.reserveInput).not.toHaveBeenCalled();
		expect(events.map(({ type }) => type)).toEqual(["agent_start", "agent_end"]);
	});

	it("CORE-05 does not dispatch a request cancelled during awaited preparation", async () => {
		const { run, host, signal } = setup([stop()]);
		const pending = Promise.withResolvers<Awaited<ReturnType<RunHost["prepareRequest"]>>>();
		const request = await host.prepareRequest(signal.signal);
		host.prepareRequest.mockReturnValueOnce(pending.promise);
		const running = run();
		signal.abort();
		pending.resolve(request);
		expect(await running).toEqual({ status: "aborted", messages: [] });
		expect(host.stream).not.toHaveBeenCalled();
	});

	it("A cancelled run settles when request preparation never resolves", async () => {
		const { run, host, signal, timer } = setup([]);
		const pending = Promise.withResolvers<never>();
		host.prepareRequest.mockReturnValueOnce(pending.promise);
		const running = run();
		signal.abort();
		expect(host.scheduleTimer).toHaveBeenCalledTimes(1);
		(await timer.promise)();
		expect(await running).toEqual({ status: "aborted", messages: [] });
		expect(host.stream).not.toHaveBeenCalled();
		pending.reject(new Error("late failure"));
	});

	it.each(["beforeToolCall", "afterToolCall", "finishTurn"] as const)(
		"Aborting bounds a stalled %s callback at the grace deadline",
		async (port) => {
			const toolResult = result("kept");
			const execute = vi.fn<ExecutableTool["execute"]>(async () => toolResult);
			const { run, host, signal, timer } = setup([toolTurn(call("echo"))], [tool("echo", execute)]);
			const entered = Promise.withResolvers<void>();
			const pending = Promise.withResolvers<never>();
			const running = run({
				[port]: () => {
					entered.resolve();
					return pending.promise;
				},
			});
			await entered.promise;
			signal.abort();
			expect(host.scheduleTimer).toHaveBeenCalledTimes(1);
			(await timer.promise)();
			const outcome = await running;
			expect(outcome.status).toBe("aborted");
			expect(execute).toHaveBeenCalledTimes(port === "beforeToolCall" ? 0 : 1);
			expect(toolMessages(outcome.messages)).toMatchObject([
				port === "beforeToolCall"
					? { isError: true, details: { aborted: true } }
					: { isError: false, content: toolResult.content },
			]);
			pending.reject(new Error("late failure"));
		},
	);

	it.each(["commit", "commitInput"] as const)(
		"Waits for the in-flight %s journal write after the abort deadline",
		async (port) => {
			const { run, host, signal, timer, queue } = setup([stop()]);
			const queued = queue.enqueue("followUp", user("queued"));
			const entered = Promise.withResolvers<void>();
			const write = Promise.withResolvers<void>();
			let settled = false;
			const running = run(
				port === "commit"
					? {
							async commit(message) {
								entered.resolve();
								await write.promise;
								return host.commit(message);
							},
						}
					: {
							async commitInput(reservation, id) {
								entered.resolve();
								return queue.admit(reservation, id, async () => {
									await write.promise;
									return host.commit(queued.message);
								});
							},
						},
			).then((outcome) => {
				settled = true;
				return outcome;
			});
			await entered.promise;
			signal.abort();
			(await timer.promise)();
			await Promise.resolve();
			expect(settled).toBe(false);
			write.resolve();
			const outcome = await running;
			expect(outcome.status).toBe("aborted");
			expect(outcome.messages.at(-1)?.role).toBe(port === "commit" ? "assistant" : "user");
		},
	);

	it("commits a provider's aborted terminal message with content and billed usage and never executes its tool calls", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async () => result("never"));
		const { run, host, signal, events, queue, cancelTimer } = setup([], [tool("echo", execute)]);
		const stream = createAssistantMessageEventStream();
		host.stream.mockReturnValueOnce(stream);
		const started = Promise.withResolvers<void>();
		const partial = fauxAssistantMessage("first visible text", { stopReason: "pending" });
		const terminal = fauxAssistantMessage([...partial.content, call("echo")], { stopReason: "aborted" });
		terminal.usage = { ...terminal.usage, input: 42, output: 7, cacheRead: 12, totalTokens: 61 };
		queue.enqueue("steer", user("keep queued"));
		const emit: RunHost["emit"] = (event) => {
			if (event.type === "message_start") started.resolve();
		};
		const running = run({ emit });
		stream.push({ type: "start", partial });
		await started.promise;
		signal.abort();
		expect(host.scheduleTimer).toHaveBeenCalledWith(expect.any(Function), 2000);
		expect(host.commit).not.toHaveBeenCalled();
		stream.push({ type: "error", reason: "aborted", error: terminal });
		const outcome = await running;
		const expected = { ...terminal, thinkingLevel: "off" };
		expect(outcome).toEqual({ status: "aborted", messages: [expected] });
		expect(host.commit).toHaveBeenCalledTimes(1);
		expect(execute).not.toHaveBeenCalled();
		expect(host.reserveInput).not.toHaveBeenCalled();
		expect(queue.snapshot()).toHaveLength(1);
		expect(cancelTimer).toHaveBeenCalledTimes(1);
		expect(events.slice(-3)).toEqual([
			{ type: "message_end", message: expected },
			{ type: "turn_end", message: expected, toolResults: [] },
			{ type: "agent_end", messages: [expected] },
		]);
	});

	it("ends a stalled stream at the host's grace deadline and commits the last partial snapshot", async () => {
		const { run, host, signal, timer } = setup([]);
		const stream = createAssistantMessageEventStream();
		const end = vi.spyOn(stream, "end");
		const partial = fauxAssistantMessage("initial", { stopReason: "pending" });
		const latest = fauxAssistantMessage("latest visible text", { stopReason: "pending" });
		latest.usage = { ...latest.usage, input: 9, output: 3, totalTokens: 12 };
		host.stream.mockReturnValueOnce(stream);
		const updated = Promise.withResolvers<void>();
		const running = run({
			abortGraceMs: 25,
			emit: (event) => {
				if (event.type === "message_update") updated.resolve();
			},
		});
		stream.push({ type: "start", partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "visible text", partial: latest });
		await updated.promise;
		signal.abort();
		const expire = await timer.promise;
		expect(host.scheduleTimer).toHaveBeenCalledWith(expect.any(Function), 25);
		expect(end).not.toHaveBeenCalled();
		expect(host.commit).not.toHaveBeenCalled();
		expire();
		const outcome = await running;
		expect(end).toHaveBeenCalledTimes(1);
		expect(outcome).toMatchObject({
			status: "aborted",
			messages: [
				{
					role: "assistant",
					content: latest.content,
					usage: latest.usage,
					stopReason: "aborted",
					errorMessage: "Request was aborted",
				},
			],
		});
		const saved = outcome.messages[0];
		expect(saved?.role === "assistant" && saved.content).not.toBe(latest.content);
	});

	it("commits nothing when an aborted stream has delivered no events at the grace deadline", async () => {
		const { run, host, signal, timer, events } = setup([]);
		const dispatched = Promise.withResolvers<void>();
		host.stream.mockImplementationOnce(() => {
			dispatched.resolve();
			return createAssistantMessageEventStream();
		});
		const running = run();
		await dispatched.promise;
		signal.abort();
		(await timer.promise)();
		expect(await running).toEqual({ status: "aborted", messages: [] });
		expect(host.commit).not.toHaveBeenCalled();
		expect(events.map(({ type }) => type)).toEqual(["agent_start", "agent_end"]);
	});

	it("settles at the grace deadline while a dispatched stream is still opening", async () => {
		const { run, host, signal, timer } = setup([]);
		const dispatched = Promise.withResolvers<void>();
		const opening = Promise.withResolvers<ReturnType<typeof createAssistantMessageEventStream>>();
		host.stream.mockImplementationOnce(() => {
			dispatched.resolve();
			return opening.promise;
		});
		const running = run();
		await dispatched.promise;
		signal.abort();
		(await timer.promise)();
		expect(await running).toEqual({ status: "aborted", messages: [] });
		const lateStream = createAssistantMessageEventStream();
		const end = vi.spyOn(lateStream, "end");
		opening.resolve(lateStream);
		await opening.promise;
		expect(end).toHaveBeenCalledTimes(1);
	});

	it("CORE-02 joins outstanding tools on abort, commits one aborted result each, and preserves input", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let starts = 0;
		const { run, host, signal, queue, faux, events } = setup(
			[toolTurn(call("echo", "first"), call("echo", "second"))],
			[
				tool("echo", async () => {
					if (++starts === 2) started.resolve();
					await finish.promise;
					throw new Error("cancelled without a result");
				}),
			],
		);
		const running = run();
		await started.promise;
		queue.enqueue("steer", user("keep queued"));
		signal.abort();
		await Promise.resolve();
		expect(events.some(({ type }) => type === "agent_end")).toBe(false);
		finish.resolve();
		const outcome = await running;
		expect(outcome.status).toBe("aborted");
		expect(toolMessages(outcome.messages)).toEqual(
			["first", "second"].map((id) =>
				expect.objectContaining({
					toolCallId: id,
					isError: true,
					details: { aborted: true },
					content: result("cancelled without a result").content,
				}),
			),
		);
		expect(events.filter(({ type }) => type === "tool_execution_end")).toHaveLength(2);
		expect(host.reserveInput).not.toHaveBeenCalled();
		expect(queue.snapshot()).toHaveLength(1);
		expect(faux.state.callCount).toBe(1);
	});

	it("keeps a finished tool's result when abort occurs before finalization and cancels its parallel peer", async () => {
		const peer = Promise.withResolvers<void>();
		const { run, signal } = setup(
			[toolTurn(call("echo", "finished"), call("echo", "cancelled"))],
			[
				tool("echo", async (id) => {
					if (id === "finished") return result("write succeeded");
					await peer.promise;
					throw new Error("peer cancelled");
				}),
			],
		);
		const afterToolCall = vi.fn<NonNullable<RunHost["afterToolCall"]>>(({ toolCall }) => {
			expect(toolCall.id).toBe("finished");
			signal.abort();
			peer.resolve();
			return { content: result("late policy result").content };
		});
		const outcome = await run({ afterToolCall });
		expect(outcome.status).toBe("aborted");
		expect(afterToolCall).toHaveBeenCalledTimes(1);
		expect(toolMessages(outcome.messages)).toMatchObject([
			{ toolCallId: "finished", content: result("write succeeded").content, isError: false },
			{ toolCallId: "cancelled", details: { aborted: true }, isError: true },
		]);
	});

	it("keeps a real tool result returned after abort and skips its after-tool policy", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { run, signal } = setup(
			[toolTurn(call("echo"))],
			[
				tool("echo", async () => {
					started.resolve();
					await finish.promise;
					return result("write succeeded");
				}),
			],
		);
		const afterToolCall = vi.fn<NonNullable<RunHost["afterToolCall"]>>();
		const running = run({ afterToolCall });
		await started.promise;
		signal.abort();
		finish.resolve();
		const outcome = await running;
		expect(outcome.status).toBe("aborted");
		expect(afterToolCall).not.toHaveBeenCalled();
		expect(toolMessages(outcome.messages)).toMatchObject([
			{ toolCallId: "echo", content: result("write succeeded").content, isError: false },
		]);
	});

	it("finalizes all calls if abort happens during sequential preparation", async () => {
		const execute = vi.fn<ExecutableTool["execute"]>(async () => result("never"));
		const { run, signal } = setup([toolTurn(call("echo", "first"), call("echo", "second"))], [tool("echo", execute)]);
		const beforeToolCall = vi.fn(() => {
			signal.abort();
			return undefined;
		});
		const outcome = await run({ beforeToolCall, toolExecution: "sequential" });
		expect(outcome.status).toBe("aborted");
		expect(beforeToolCall).toHaveBeenCalledTimes(1);
		expect(execute).not.toHaveBeenCalled();
		expect(toolMessages(outcome.messages).map(({ details }) => details)).toEqual([
			{ aborted: true },
			{ aborted: true },
		]);
	});

	it("aborts between turns without claiming input", async () => {
		const { run, host, signal, queue, faux } = setup([stop(), stop()]);
		queue.enqueue("followUp", user("keep queued"));
		const emit: RunHost["emit"] = (event) => {
			if (event.type === "turn_end") signal.abort();
		};
		const outcome = await run({ emit });
		expect(outcome.status).toBe("aborted");
		expect(faux.state.callCount).toBe(1);
		expect(host.reserveInput).not.toHaveBeenCalled();
		expect(queue.snapshot()).toHaveLength(1);
	});

	it("releases a reservation when aborted before the first item is admitted", async () => {
		const { run, host, signal, queue } = setup([stop()]);
		const item = queue.enqueue("steer", user("keep queued"));
		host.reserveInput.mockImplementationOnce((kind) => {
			const reservation = queue.reserve(kind, "all");
			signal.abort();
			return reservation;
		});
		expect((await run()).status).toBe("aborted");
		expect(host.commitInput).not.toHaveBeenCalled();
		expect(queue.snapshot()).toEqual([item]);
	});

	it("does not admit the rest of a batch after an in-flight input commit is cancelled", async () => {
		const { run, host, signal, queue, faux } = setup([stop()]);
		const first = queue.enqueue("steer", user("already admitted"));
		const second = queue.enqueue("steer", user("keep queued"));
		const commit = host.commitInput.getMockImplementation();
		host.commitInput.mockImplementationOnce(async (...args) => {
			const message = await commit?.(...args);
			signal.abort();
			return message;
		});
		const outcome = await run();
		expect(outcome.status).toBe("aborted");
		expect(outcome.messages.at(-1)).toEqual(first.message);
		expect(host.commitInput).toHaveBeenCalledTimes(1);
		expect(queue.snapshot()).toEqual([second]);
		expect(faux.state.callCount).toBe(1);
	});

	it("CORE-06 publishes the committed replacement message and isolates synchronous observer exceptions", async () => {
		const { run, host, observerErrors, events } = setup([stop("original")]);
		const entered = Promise.withResolvers<void>();
		const commitGate = Promise.withResolvers<void>();
		const originalCommit = host.commit;
		const emit: RunHost["emit"] = (event) => {
			if (event.type === "message_end") throw new Error("observer failure");
		};
		const running = run({
			emit,
			commit: async (message) => {
				entered.resolve();
				await commitGate.promise;
				return originalCommit({ ...message, timestamp: 123 });
			},
		});
		await entered.promise;
		expect(events.some(({ type }) => type === "message_end")).toBe(false);
		commitGate.resolve();
		const outcome = await running;
		expect(outcome.status).toBe("completed");
		expect(outcome.messages[0]?.timestamp).toBe(123);
		expect(events.find((event) => event.type === "message_end")?.message).toBe(outcome.messages[0]);
		expect(observerErrors).toEqual([new Error("observer failure")]);
	});

	it("CORE-07 settles while a terminal observer waits for the run promise", async () => {
		const { run } = setup([stop()]);
		const seen = Promise.withResolvers<string>();
		const emit: RunHost["emit"] = async (event) => {
			if (event.type === "agent_end") seen.resolve((await running).status);
		};
		const running = run({ emit });
		expect(await seen.promise).toBe("completed");
	});

	it("CORE-08 joins peers and retains results across throwing and rejecting progress observers", async () => {
		const finish = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const fastest = Promise.withResolvers<void>();
		let lateUpdate: (() => void) | undefined;
		const { run, events, observerErrors } = setup(
			[toolTurn(call("echo", "first"), call("echo", "second")), stop()],
			[
				tool("echo", async (id, args, signal, update) => {
					update?.(result(id));
					if (id === "first") lateUpdate = () => update?.(result("late"));
					else {
						waiting.resolve();
						await finish.promise;
					}
					return result(id);
				}),
			],
		);
		const emit: RunHost["emit"] = (event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "first") fastest.resolve();
			if (event.type !== "tool_execution_update") return;
			if (event.toolCallId === "first") throw new Error("synchronous");
			return Promise.reject(new Error("asynchronous"));
		};
		const running = run({ emit });
		await waiting.promise;
		await fastest.promise;
		lateUpdate?.();
		expect(events.filter(({ type }) => type === "tool_execution_update")).toHaveLength(2);
		expect(events.some(({ type }) => type === "agent_end")).toBe(false);
		finish.resolve();
		const outcome = await running;
		expect(outcome.status).toBe("completed");
		expect(toolMessages(outcome.messages).map(({ content }) => content)).toEqual([
			result("first").content,
			result("second").content,
		]);
		expect(observerErrors).toEqual([new Error("synchronous"), new Error("asynchronous")]);
	});

	it("CORE-25 delivers progress synchronously and never waits for observer promises to resolve", async () => {
		const pendingObserver = Promise.withResolvers<void>();
		let toolUpdates = 0;
		let messageUpdates = 0;
		const { run } = setup(
			[toolTurn(call("echo")), stop()],
			[
				tool("echo", async (id, args, signal, update) => {
					update?.(result("partial"));
					expect(toolUpdates).toBe(1);
					return result("final");
				}),
			],
		);
		const emit: RunHost["emit"] = (event) => {
			if (event.type === "tool_execution_update") toolUpdates++;
			else if (event.type === "message_update") messageUpdates++;
			else return;
			return pendingObserver.promise;
		};
		expect((await run({ emit })).status).toBe("completed");
		expect(messageUpdates).toBeGreaterThan(1);
		expect(toolUpdates).toBe(1);
		pendingObserver.resolve();
	});

	it("CORE-09 distinguishes a provider-aborted attempt from a completed or provider-error attempt", async () => {
		const providerAborted = setup([
			fauxAssistantMessage("stopped", { stopReason: "aborted", errorMessage: "cancelled" }),
		]);
		expect(await providerAborted.run()).toMatchObject({
			status: "aborted",
			messages: [{ role: "assistant", stopReason: "aborted", errorMessage: "cancelled" }],
		});

		const providerError = setup([fauxAssistantMessage("", { stopReason: "error", errorMessage: "unavailable" })]);
		const outcome = await providerError.run();
		expect(outcome).toMatchObject({
			status: "error",
			message: { role: "assistant", stopReason: "error", errorMessage: "unavailable" },
			messages: [{ role: "assistant", stopReason: "error" }],
		});
		expect(providerError.events.slice(-2).map(({ type }) => type)).toEqual(["turn_end", "agent_end"]);
		expect(providerError.host.reserveInput).not.toHaveBeenCalled();
	});

	it("CORE-28 prepares every request once after commits and uses its exact model, thinking level, context, and options", async () => {
		const { run, host, signal, faux, queue, transcript } = setup([stop(), stop()]);
		queue.enqueue("steer", user("next input"));
		const firstContext: Context = { systemPrompt: "first", messages: [user("first projection")] };
		const secondContext: Context = { systemPrompt: "second", messages: [user("second projection")], tools: [] };
		const [fast, thinker] = faux.models;
		if (!thinker) throw new Error("Test requires a second model");
		host.prepareRequest
			.mockImplementationOnce(() => ({
				model: fast,
				context: firstContext,
				thinkingLevel: "off",
				options: { maxTokens: 37 },
			}))
			.mockImplementationOnce(() => {
				expect(transcript.at(-1)).toMatchObject({ content: "next input" });
				return { model: thinker, context: secondContext, thinkingLevel: "high", options: { maxTokens: 55 } };
			});
		const outcome = await run();
		expect(outcome.status).toBe("completed");
		expect(host.prepareRequest.mock.calls).toEqual([[signal.signal], [signal.signal]]);
		expect(host.stream.mock.calls).toEqual([
			[fast, firstContext, { signal: signal.signal, reasoning: undefined, maxTokens: 37 }],
			[thinker, secondContext, { signal: signal.signal, reasoning: "high", maxTokens: 55 }],
		]);
		expect(host.stream.mock.calls[1]?.[1]).toBe(secondContext);
		expect(
			outcome.messages.filter((message) => message.role === "assistant").map(({ thinkingLevel }) => thinkingLevel),
		).toEqual(["off", "high"]);
	});
});
