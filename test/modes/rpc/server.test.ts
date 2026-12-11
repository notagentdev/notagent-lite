import { once } from "node:events";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { defineTool } from "../../../src/extensions/index.ts";
import { maxRpcFrameBytes } from "../../../src/modes/rpc/jsonl.ts";
import type { RpcExtensionUIRequest, RpcResponse } from "../../../src/modes/rpc/protocol.ts";
import { parseOutput } from "../../../src/modes/rpc/validate-output.ts";
import { rpcFixture } from "./fixture.ts";

const isDialog = (record: { type: string }): record is RpcExtensionUIRequest => record.type === "extension_ui_request";

it("acknowledges the prompt and streams the turn and tool lifecycle in order", async () => {
	const fixture = await rpcFixture(
		[fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }, { id: "call" })), fauxAssistantMessage("complete")],
		{
			extensions: [
				(pi) =>
					pi.registerTool(
						defineTool({
							name: "echo",
							label: "Echo",
							description: "Echo text",
							parameters: Type.Object({ text: Type.String() }),
							async execute(id, { text }, signal, update) {
								signal?.throwIfAborted();
								const result = { content: [{ type: "text" as const, text }], details: { id } };
								update?.(result);
								return result;
							},
						}),
					),
			],
		},
	);
	const { request, waitFor, records, input, done } = fixture;
	expect(await request({ type: "prompt", message: "start" })).toMatchObject({
		success: true,
		data: { disposition: "started" },
	});
	await waitFor((event) => event.type === "agent_settled");
	const types = records.map(({ type }) => type).filter((type) => type !== "message_update");
	expect(types).toEqual([
		"response",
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
	const updates = records.filter((record) => record.type === "message_update");
	expect(updates.length).toBeGreaterThan(0);
	for (const event of updates) {
		expect(event).not.toHaveProperty("message");
		expect(event.assistantMessageEvent).not.toHaveProperty("partial");
		expect(event.usage).toHaveProperty("totalTokens");
	}
	expect(updates.find((event) => event.assistantMessageEvent.type === "toolcall_start")).toMatchObject({
		assistantMessageEvent: { id: "call", toolName: "echo" },
	});
	expect(await request({ type: "get_last_assistant_text" })).toMatchObject({ data: { text: "complete" } });
	input.end();
	expect(await done).toBe(0);
});

it("responds to a startup dialog before dispatching ordinary commands", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", async (event, ctx) => {
					expect(event.reason).toBe("startup");
					expect(ctx.hasUI).toBe(true);
					const choice = await ctx.ui.editor("Startup", "initial");
					ctx.ui.notify(choice ?? "no answer", "info");
				});
			},
		],
	});
	fixture.send({ type: "get_state", id: "reserved" });
	const dialog = await fixture.waitFor(isDialog);
	expect(dialog).toMatchObject({ method: "editor", title: "Startup", prefill: "initial" });
	expect(fixture.records.some((record) => record.type === "response")).toBe(false);
	fixture.send({ type: "extension_ui_response", id: "different", value: "wrong" });
	fixture.send({ type: "extension_ui_response", id: dialog.id, value: "answered" });
	expect(await fixture.response("reserved")).toMatchObject({ success: true });
	expect(fixture.records.filter((record) => record.type === "response")).toHaveLength(1);
	expect(fixture.records).toContainEqual(expect.objectContaining({ method: "notify", message: "answered" }));
});

it("times out an unanswered dialog and aborts an untimed dialog in a command", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.registerCommand("timeout", {
					description: "Timeout",
					async handler(args, ctx) {
						expect(args).toBe("");
						const confirmed = await ctx.ui.confirm("Timeout", "Will not answer", { timeout: 15 });
						ctx.ui.notify(String(confirmed));
					},
				});
				pi.registerCommand("abort-dialog", {
					description: "Abort dialog",
					async handler(args, ctx) {
						expect(args).toBe("");
						const value = await ctx.ui.input("Abort");
						ctx.ui.notify(value ?? "cancelled");
					},
				});
			},
		],
	});
	const { request, send, response, waitFor, records } = fixture;
	expect(await request({ type: "prompt", message: "/timeout" })).toMatchObject({
		success: true,
		data: { disposition: "handled" },
	});
	expect(records).toContainEqual(
		expect.objectContaining({ type: "extension_ui_request", method: "notify", message: "false" }),
	);
	send({ type: "prompt", message: "/abort-dialog", id: "input" });
	await waitFor((event) => event.type === "extension_ui_request" && event.method === "input");
	expect(await request({ type: "abort" })).toMatchObject({ success: true });
	expect(await response("input")).toMatchObject({ success: true, data: { disposition: "handled" } });
	expect(records).toContainEqual(
		expect.objectContaining({ type: "extension_ui_request", method: "notify", message: "cancelled" }),
	);
});

it("delivers steering and follow-up in order during a run and cancels a subsequent run", async () => {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const enteredLast = Promise.withResolvers<void>();
	const fixture = await rpcFixture([
		async () => {
			entered.resolve();
			await resume.promise;
			return fauxAssistantMessage("one");
		},
		fauxAssistantMessage("two"),
		fauxAssistantMessage("three"),
		async (context, options) => {
			expect(context.messages.length).toBeGreaterThan(0);
			enteredLast.resolve();
			if (options?.signal && !options.signal.aborted) {
				const signal = options.signal;
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			}
			return fauxAssistantMessage("cancelled", { stopReason: "aborted" });
		},
	]);
	const { request, waitFor, runtime, faux } = fixture;
	try {
		await request({ type: "prompt", message: "first" });
		await entered.promise;
		expect(await request({ type: "steer", message: "steering" })).toMatchObject({ data: { disposition: "queued" } });
		expect(await request({ type: "follow_up", message: "follow-up" })).toMatchObject({
			data: { disposition: "queued" },
		});
		expect(await request({ type: "get_state" })).toMatchObject({ data: { pendingMessageCount: 2 } });
	} finally {
		resume.resolve();
	}
	await waitFor((record) => record.type === "agent_settled");
	expect(faux.state.callCount).toBe(3);
	expect(runtime.messages.filter((message) => message.role === "user").map(({ content }) => content)).toEqual(
		["first", "steering", "follow-up"].map((text) => [{ type: "text", text }]),
	);
	await request({ type: "prompt", message: "cancel me" });
	await enteredLast.promise;
	expect(await request({ type: "abort" })).toMatchObject({ success: true });
	await waitFor((record) => record.type === "agent_settled" && record.aborted);
});

it("correlates out-of-order query responses and applies mutations in arrival order", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) =>
				pi.registerCommand("block", {
					description: "Wait for a dialog",
					async handler(args, ctx) {
						expect(args).toBe("");
						await ctx.ui.select("Pause", ["continue"]);
						pi.setSessionName("first");
					},
				}),
		],
	});
	const { send, response, waitFor, request, records } = fixture;
	send({ type: "prompt", id: "slow", message: "/block" });
	const dialog = await waitFor(isDialog);
	send({ type: "set_session_name", id: "second", name: "  second  " });
	send({ type: "set_session_name", id: "third", name: "third" });
	send({ type: "get_state", id: "fast" });
	expect(await response("fast")).toMatchObject({ command: "get_state", success: true });
	expect(records.filter((r) => r.type === "response").map(({ id }) => id)).toEqual(["fast"]);
	send({ type: "extension_ui_response", id: dialog.id, value: "continue" });
	expect(await response("slow")).toMatchObject({ command: "prompt", data: { disposition: "handled" } });
	await response("third");
	expect(records.filter((r) => r.type === "response").map(({ id }) => id)).toEqual(["fast", "slow", "second", "third"]);
	expect(await request({ type: "get_state" })).toMatchObject({ data: { sessionName: "third" } });
});

it("bounds queued commands and still admits abort and dialog replies during a burst", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) =>
				pi.registerCommand("pause", {
					description: "Hold",
					async handler(args, ctx) {
						expect(args).toBe("");
						await ctx.ui.editor("Hold");
					},
				}),
		],
	});
	const { send, waitFor, response, records } = fixture;
	send({ type: "prompt", id: "blocking", message: "/pause" });
	const dialog = await waitFor(isDialog);
	for (let index = 0; index < 64; index++)
		send({ type: "set_session_name", id: `burst-${index}`, name: String(index) });
	expect(await response("burst-63")).toMatchObject({ success: false, error: "RPC server is busy" });
	send({ type: "extension_ui_response", id: dialog.id, value: "done" });
	send({ type: "abort", id: "control" });
	expect(await response("control")).toMatchObject({ success: true });
	expect(await response("blocking")).toMatchObject({ success: true });
	await response("burst-29");
	const rejected = records.filter(
		(record): record is RpcResponse =>
			record.type === "response" && !!record.id?.startsWith("burst-") && !record.success,
	);
	expect(rejected).toHaveLength(34);
});

it("returns parse errors and drains the last unterminated command after EOF", async () => {
	const fixture = await rpcFixture([fauxAssistantMessage("finished")], { delayOutput: 2 });
	fixture.input.write("null\n[\n");
	fixture.input.write(`${"x".repeat(maxRpcFrameBytes + 1)}\n`);
	fixture.input.end('{"type":"prompt","id":"last","message":"EOF"}');
	expect(await fixture.done).toBe(0);
	expect(fixture.records.filter((record) => record.type === "response")).toEqual([
		expect.objectContaining({ success: false, command: "parse" }),
		expect.objectContaining({ success: false, command: "parse" }),
		expect.objectContaining({ success: false, command: "parse", error: expect.stringContaining("size limit") }),
		expect.objectContaining({ success: true, id: "last", data: { disposition: "started" } }),
	]);
	expect(fixture.records.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });
});

it.each([
	// Windows delivers Ctrl+Break to JavaScript. SIGTERM is a forced termination there.
	process.platform === "win32" ? (["SIGBREAK", 149] as const) : (["SIGTERM", 143] as const),
	["SIGHUP", 129],
] as const)("aborts and drains pending frames on %s", async (signal, code) => {
	const entered = Promise.withResolvers<void>();
	const fixture = await rpcFixture(
		[
			async (context, options) => {
				expect(context.messages.length).toBeGreaterThan(0);
				entered.resolve();
				if (options?.signal && !options.signal.aborted) {
					const abort = options.signal;
					await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
				}
				return fauxAssistantMessage("interrupted", { stopReason: "aborted" });
			},
		],
		{ delayOutput: 4 },
	);
	fixture.send({ type: "prompt", id: "running", message: "run" });
	await entered.promise;
	fixture.signals.emit(signal);
	expect(await fixture.done).toBe(code);
	expect(fixture.records).toContainEqual(expect.objectContaining({ type: "response", success: true, id: "running" }));
	expect(fixture.records.at(-1)).toMatchObject({ type: "agent_settled", aborted: true });
	expect(fixture.signals.listenerCount(signal)).toBe(0);
});

it("maps model, thinking, queue, shell, stats and session commands to the runtime", async () => {
	const { request, waitFor, records, runtime, faux } = await rpcFixture([fauxAssistantMessage("answer")], {
		persist: true,
	});
	expect(await request({ type: "get_available_models" })).toMatchObject({
		data: {
			models: expect.arrayContaining([
				expect.objectContaining({ provider: "rpc-test", id: "first" }),
				expect.objectContaining({ provider: "rpc-test", id: "second" }),
			]),
		},
	});
	expect(await request({ type: "set_model", provider: "rpc-test", modelId: "missing" })).toMatchObject({
		success: false,
	});
	expect(await request({ type: "set_model", provider: "rpc-test", modelId: "second" })).toMatchObject({
		data: { id: "second" },
	});
	runtime.setScopedModels([{ model: faux.getModel() }]);
	expect(await request({ type: "cycle_model" })).toMatchObject({ data: { model: { id: "first" }, isScoped: true } });
	expect(await request({ type: "set_thinking_level", level: "low" })).toMatchObject({ success: true });
	expect(await request({ type: "cycle_thinking_level" })).toMatchObject({ data: { level: "medium" } });
	expect(await request({ type: "get_available_thinking_levels" })).toMatchObject({
		data: { levels: expect.arrayContaining(["off", "medium"]) },
	});
	expect(await request({ type: "set_steering_mode", mode: "all" })).toMatchObject({ success: true });
	expect(await request({ type: "set_follow_up_mode", mode: "all" })).toMatchObject({ success: true });
	expect(await request({ type: "set_auto_compaction", enabled: false })).toMatchObject({ success: true });
	expect(await request({ type: "set_auto_retry", enabled: true })).toMatchObject({ success: true });
	expect(await request({ type: "abort_retry" })).toMatchObject({ success: true });
	expect(await request({ type: "compact", customInstructions: "Keep decisions" })).toMatchObject({ success: false });
	expect(await request({ type: "steer", message: "queued" })).toMatchObject({ data: { disposition: "queued" } });
	expect(await request({ type: "clear_queue" })).toMatchObject({ data: { steering: ["queued"], followUp: [] } });
	expect(
		await request({
			type: "bash",
			command: 'console.log("shell"); process.exitCode = 2;',
			id: "shell",
			excludeFromContext: true,
		}),
	).toMatchObject({
		success: true,
		data: { exitCode: 2, output: "shell\n", cancelled: false },
	});
	expect(records).toContainEqual(
		expect.objectContaining({ type: "bash_execution_update", id: "shell", delta: "shell\n" }),
	);
	expect(await request({ type: "abort_bash" })).toMatchObject({ success: true });
	expect(await request({ type: "set_session_name", name: " " })).toMatchObject({ success: false });
	await request({ type: "prompt", message: "<script>user prompt</script>" });
	await waitFor((record) => record.type === "agent_settled");
	expect(await request({ type: "get_session_stats" })).toMatchObject({
		data: { userMessages: 1, assistantMessages: 1 },
	});
	expect(await request({ type: "get_messages" })).toMatchObject({
		data: { messages: expect.arrayContaining([expect.objectContaining({ role: "assistant" })]) },
	});
	const fork = await request({ type: "get_fork_messages" });
	if (!fork.success || fork.command !== "get_fork_messages" || !fork.data.messages[0])
		throw new Error("Missing fork entry");
	const entryId = fork.data.messages[0].entryId;
	expect(await request({ type: "get_entries", since: "unknown" })).toMatchObject({ success: false });
	const entries = await request({ type: "get_entries", since: entryId });
	expect(entries).toMatchObject({
		data: { entries: expect.arrayContaining([expect.objectContaining({ type: "message" })]) },
	});
	expect(await request({ type: "get_tree" })).toMatchObject({
		data: { tree: expect.any(Array), leafId: expect.any(String) },
	});
	expect(await request({ type: "get_commands" })).toMatchObject({ data: { commands: [] } });
	const sessionPath = runtime.sessionFile;
	if (!sessionPath) throw new Error("Missing persisted session");
	expect(await request({ type: "clone" })).toMatchObject({ success: true, data: { cancelled: false } });
	expect(await request({ type: "switch_session", sessionPath })).toMatchObject({
		success: true,
		data: { cancelled: false },
	});
	expect(await request({ type: "fork", entryId })).toMatchObject({
		data: { cancelled: false, text: "<script>user prompt</script>" },
	});
	expect(await request({ type: "new_session", parentSession: sessionPath })).toMatchObject({
		data: { cancelled: false },
	});
	expect(runtime.sessionManager.getHeader().parentSession).toBe(sessionPath);
});

it("lets an extension-requested shutdown finish an active dialog and command", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.registerCommand("quit", {
					description: "Quit after confirmation",
					async handler(args, ctx) {
						ctx.shutdown();
						const confirmed = await ctx.ui.confirm("Quit", args);
						ctx.ui.notify(confirmed ? "confirmed" : "cancelled");
					},
				});
			},
		],
	});
	fixture.send({ type: "prompt", message: "/quit Confirm shutdown", id: "quit" });
	const dialog = await fixture.waitFor(isDialog);
	expect(dialog).toMatchObject({ method: "confirm", message: "Confirm shutdown" });
	fixture.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
	expect(await fixture.done).toBe(0);
	expect(fixture.records).toContainEqual(expect.objectContaining({ method: "notify", message: "confirmed" }));
	expect(await fixture.response("quit")).toMatchObject({ success: true, data: { disposition: "handled" } });
});

it("settles unanswered startup dialogs when the client closes stdin", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", async (event, ctx) => {
					const confirmed = await ctx.ui.confirm("Startup", event.reason);
					ctx.ui.notify(String(confirmed));
				});
			},
		],
	});
	await fixture.waitFor(isDialog);
	fixture.input.end('{"type":"get_state","id":"eof"}');
	expect(await fixture.done).toBe(0);
	expect(fixture.records).toContainEqual(expect.objectContaining({ method: "notify", message: "false" }));
	expect(await fixture.response("eof")).toMatchObject({ success: true });
});

it("returns a committed checkpoint from manual compaction", async () => {
	const fixture = await rpcFixture(
		[
			fauxAssistantMessage("First response"),
			fauxAssistantMessage("Recent response"),
			fauxAssistantMessage("Summarized history"),
			fauxAssistantMessage("Recent turn prefix"),
		],
		{ settings: { compaction: { enabled: false, keepRecentTokens: 1 } } },
	);
	for (const message of ["First turn", "Most recent turn"]) {
		expect(await fixture.request({ type: "prompt", message })).toMatchObject({ success: true });
		await fixture.runtime.waitForIdle();
	}
	expect(await fixture.request({ type: "compact", customInstructions: "Keep decisions" })).toMatchObject({
		success: true,
		data: { summary: expect.stringContaining("Summarized history"), firstKeptEntryId: expect.any(String) },
	});
	expect(fixture.records).toContainEqual(expect.objectContaining({ type: "compaction_start", reason: "manual" }));
	expect(fixture.records).toContainEqual(expect.objectContaining({ type: "compaction_end", aborted: false }));
});

it("admits shell cancellation while a mutation is waiting", async () => {
	const fixture = await rpcFixture();
	fixture.send({ type: "bash", id: "shell", command: 'console.log("started"); setInterval(() => undefined, 1000)' });
	await fixture.waitFor((record) => record.type === "bash_execution_update" && record.id === "shell");
	fixture.send({ type: "set_session_name", id: "name", name: "after shell" });
	expect(await fixture.request({ type: "abort_bash" })).toMatchObject({ success: true });
	expect(await fixture.response("shell")).toMatchObject({ success: true, data: { cancelled: true } });
	expect(await fixture.response("name")).toMatchObject({ success: true });
});

it("ends a connection that exceeds the shared output budget", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.registerCommand("oversized-output", {
					description: "Emit a large notification",
					async handler(args, ctx) {
						ctx.ui.notify(args.repeat(17 * 1024 * 1024));
					},
				});
			},
		],
	});
	fixture.send({ type: "prompt", message: "/oversized-output x", id: "large" });
	expect(await fixture.done).toBe(1);
	expect(fixture.records).toHaveLength(0);
	expect(fixture.diagnostics.join("")).toContain("pending output limit");
});

it("rejects HTML export through a directory alias without touching the journal", async () => {
	const fixture = await rpcFixture([fauxAssistantMessage("answer")], { persist: true });
	await fixture.request({ type: "prompt", message: "persist this" });
	await fixture.waitFor((record) => record.type === "agent_settled");
	const file = fixture.runtime.sessionFile;
	if (!file) throw new Error("Missing persisted session");
	const before = await readFile(file);
	const alias = join(fixture.cwd, "alias");
	await symlink(dirname(file), alias, process.platform === "win32" ? "junction" : "dir");
	expect(
		await fixture.request({ type: "export_html", id: "export", outputPath: join(alias, basename(file)) }),
	).toMatchObject({
		id: "export",
		command: "export_html",
		success: false,
		error: "HTML export is not available in notagent-lite.",
	});
	expect(await readFile(file)).toEqual(before);
});

it("cancels queued Bash and prompt frames before startup completes", async () => {
	const gate = Promise.withResolvers<void>();
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", () => gate.promise);
			},
		],
	});
	try {
		fixture.send({ type: "bash", command: "console.log('should never run')", id: "shell" });
		fixture.send({ type: "abort_bash", id: "cancel-shell" });
		fixture.send({ type: "prompt", message: "should never generate", id: "prompt" });
		fixture.send({ type: "abort", id: "cancel-prompt" });
		expect(await fixture.response("shell")).toMatchObject({
			success: false,
			error: expect.stringContaining("before execution"),
		});
		expect(await fixture.response("prompt")).toMatchObject({
			success: false,
			error: expect.stringContaining("before execution"),
		});
		expect(await fixture.response("cancel-shell")).toMatchObject({ success: true });
		expect(await fixture.response("cancel-prompt")).toMatchObject({ success: true });
	} finally {
		gate.resolve();
	}
	expect(await fixture.request({ type: "get_state" })).toMatchObject({ success: true, data: { messageCount: 0 } });
});

it("cancels a queued shell behind an active mutation", async () => {
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) =>
				pi.registerCommand("hold-for-bash", {
					description: "Hold a mutation",
					handler: async (args, ctx) => {
						await ctx.ui.confirm(args, "Release");
					},
				}),
		],
	});
	fixture.send({ type: "prompt", message: "/hold-for-bash hold", id: "hold" });
	const dialog = await fixture.waitFor(isDialog);
	fixture.send({ type: "bash", command: "console.log('should never run')", id: "shell" });
	fixture.send({ type: "abort_bash", id: "cancel-shell" });
	expect(await fixture.response("cancel-shell")).toMatchObject({ success: true });
	expect(await fixture.response("shell")).toMatchObject({ success: false });
	fixture.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
	expect(await fixture.response("hold")).toMatchObject({ success: true });
	expect(await fixture.request({ type: "get_messages" })).toMatchObject({ success: true, data: { messages: [] } });
});

it("answers an oversized history with a correlated error and serves the next query and a smaller page", async () => {
	const large = "\u0001".repeat(3 * 1024 * 1024);
	const fixture = await rpcFixture([], {
		async seed(session) {
			await session.appendMessage({ role: "user", content: "first", timestamp: 1 });
			await session.appendMessage({ role: "user", content: large, timestamp: 2 });
		},
	});
	expect(await fixture.request({ type: "get_messages", id: "large" })).toMatchObject({
		success: false,
		id: "large",
		error: expect.stringContaining("size limit"),
	});
	expect(await fixture.request({ type: "get_state" })).toMatchObject({ success: true });
	expect(await fixture.request({ type: "get_messages", limit: 1 })).toMatchObject({
		success: true,
		data: { messages: [{ content: "first" }], nextOffset: 1 },
	});
	const page = await fixture.request({ type: "get_entries", limit: 1 });
	if (!page.success || page.command !== "get_entries") throw new Error("Missing entries page");
	expect(page.data.nextSince).toBe(page.data.entries[0]?.id);
});

it("publishes both queue lanes across enqueue, clear and claim", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fixture = await rpcFixture([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first");
		},
		fauxAssistantMessage("second"),
	]);
	await fixture.request({ type: "prompt", message: "run" });
	await started.promise;
	try {
		await fixture.request({
			type: "steer",
			message: "steering",
			images: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
		});
		await fixture.request({ type: "follow_up", message: "follow-up" });
		expect(await fixture.request({ type: "clear_queue" })).toMatchObject({
			success: true,
			data: { steering: ["steering"], followUp: ["follow-up"] },
		});
		await fixture.request({ type: "follow_up", message: "claim this" });
	} finally {
		release.resolve();
	}
	fixture.input.end();
	expect(await fixture.done).toBe(0);
	expect(fixture.records.filter((r) => r.type === "queue_update")).toEqual([
		{ type: "queue_update", steering: ["steering"], followUp: [] },
		{ type: "queue_update", steering: ["steering"], followUp: ["follow-up"] },
		{ type: "queue_update", steering: [], followUp: [] },
		{ type: "queue_update", steering: [], followUp: ["claim this"] },
		{ type: "queue_update", steering: [], followUp: [] },
	]);
});

it("rejects duplicate IDs and overlapping id-less requests without miscorrelating the accepted request", async () => {
	const gate = Promise.withResolvers<void>();
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", () => gate.promise);
			},
		],
	});
	try {
		fixture.send({ type: "get_state", id: "same" });
		fixture.send({ type: "get_state", id: "same" });
		fixture.send({ type: "get_state" });
		await fixture.waitFor((r) => r.type === "response" && !r.success && /already in use/.test(r.error));
		await fixture.waitFor((r) => r.type === "response" && !r.success && /unique IDs/.test(r.error));
	} finally {
		gate.resolve();
	}
	expect(await fixture.response("same")).toMatchObject({ success: true });
	fixture.send({ type: "get_state" });
	expect(await fixture.waitFor((r) => r.type === "response" && r.success && r.id === undefined)).toMatchObject({
		command: "get_state",
	});
});

it("returns a failing exit status when EOF cannot drain a stalled command", async () => {
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const fixture = await rpcFixture([], {
		rpc: { orderlyTimeoutMs: 20 },
		extensions: [
			(pi) =>
				pi.registerCommand("stalled", {
					description: "Stall until the test releases this command",
					async handler() {
						entered.resolve();
						await release.promise;
					},
				}),
		],
	});
	fixture.send({ type: "prompt", message: "/stalled", id: "pending" });
	await entered.promise;
	fixture.input.end();
	try {
		expect(await fixture.done).toBe(1);
		expect(fixture.diagnostics.join("")).toContain("Timed out waiting for RPC work");
	} finally {
		release.resolve();
	}
});

it("rejects invalid UTF-8 inside a JSON string and accepts the next frame", async () => {
	const fixture = await rpcFixture([]);
	fixture.input.write(
		Buffer.concat([
			Buffer.from('{"type":"prompt","id":"bad","message":"'),
			Buffer.from([0xc3, 0x28]),
			Buffer.from('"}\n'),
		]),
	);
	expect(await fixture.waitFor((r) => r.type === "response" && r.command === "parse")).toMatchObject({
		success: false,
		error: expect.stringContaining("invalid UTF-8"),
	});
	expect(await fixture.request({ type: "get_state" })).toMatchObject({ success: true, data: { messageCount: 0 } });
});

it("delivers queued large responses even when their backpressure outlasts the orderly EOF deadline", async () => {
	const fixture = await rpcFixture([], {
		delayOutput: 450,
		rpc: { orderlyTimeoutMs: 200 },
		async seed(session) {
			await session.appendMessage({ role: "user", content: "a".repeat(9 * 1024 * 1024), timestamp: 1 });
		},
	});
	await fixture.request({ type: "get_state", id: "ready" });
	fixture.send({ type: "get_messages", id: "first-large" });
	fixture.send({ type: "get_entries", id: "second-large" });
	fixture.input.end();
	expect(await fixture.done).toBe(0);
	expect(
		fixture.records.filter((record) => record.type === "response").map(({ id, success }) => [id, success]),
	).toEqual([
		["ready", true],
		["first-large", true],
		["second-large", true],
	]);
});

it("lets pending work finish when a single signal arrives during orderly EOF shutdown", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fixture = await rpcFixture([], {
		extensions: [
			(pi) =>
				pi.registerCommand("release-on-eof", {
					description: "Wait for EOF",
					async handler() {
						entered.resolve();
						await release.promise;
					},
				}),
		],
	});
	fixture.send({ type: "prompt", message: "/release-on-eof", id: "hold-work" });
	await entered.promise;
	const end = once(fixture.input, "end");
	fixture.input.end();
	await end;
	fixture.signals.emit(process.platform === "win32" ? "SIGBREAK" : "SIGTERM");
	release.resolve();
	expect(await fixture.response("hold-work")).toMatchObject({ success: true });
	expect(await fixture.done).toBe(0);
});

it("accepts an identified abort_bash during an ID-less Bash command", async () => {
	const host = await rpcFixture();
	host.send({ type: "bash", command: "console.log('shell-waiting'); setInterval(() => {}, 1000)" });
	await host.waitFor((event) => event.type === "bash_execution_update" && event.delta.includes("shell-waiting"));
	expect(await host.request({ type: "abort_bash", id: "stop" })).toMatchObject({
		success: true,
		command: "abort_bash",
	});
	expect(await host.waitFor((event) => event.type === "response" && event.id === undefined)).toMatchObject({
		success: true,
		command: "bash",
		data: { cancelled: true },
	});
});

it("accepts an identified abort while an ID-less prompt waits in an extension dialog", async () => {
	const host = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("input", async (event, ctx) => {
					await ctx.ui.confirm("Waiting prompt", event.text);
					return { action: "continue" };
				});
			},
		],
	});
	host.send({ type: "prompt", message: "waiting" });
	await host.waitFor(isDialog);
	expect(await host.request({ type: "abort", id: "stop" })).toMatchObject({ success: true, command: "abort" });
	expect(await host.waitFor((event) => event.type === "response" && event.id === undefined)).toMatchObject({
		success: false,
		command: "prompt",
	});
	expect(host.faux.state.callCount).toBe(0);
});

it("returns the same timestamped extension details in message events and history responses", async () => {
	const when = new Date("2024-04-05T06:07:08.000Z");
	const rawDetails = { when, amount: Object(42) };
	const host = await rpcFixture();
	expect(await host.request({ type: "get_state" })).toMatchObject({ success: true });
	await host.runtime.sendCustomMessage({
		customType: "timestamped",
		content: "hello",
		details: rawDetails,
		display: true,
	});
	const event = await host.waitFor((event) => event.type === "message_start" && event.message.role === "custom");
	const details = { when: when.toISOString(), amount: 42 };
	expect(event).toMatchObject({ message: { details } });
	// Both transports accept JS messages. Exercise the response boundary before the
	// default journal's JSON round trip would have converted these values.
	const message = host.runtime.messages[0];
	if (message?.role !== "custom") throw new Error("Missing custom message");
	const getter = vi.spyOn(host.runtime, "messages", "get").mockReturnValue([{ ...message, details: rawDetails }]);
	try {
		expect(await host.request({ type: "get_messages" })).toMatchObject({
			success: true,
			data: { messages: [expect.objectContaining({ details })] },
		});
	} finally {
		getter.mockRestore();
	}
});

it("preserves and validates a failed journal close in RPC without reporting a committed entry", async () => {
	const host = await rpcFixture([], {
		persist: true,
		extensions: [
			(pi) => {
				pi.on("message_end", ({ message }) =>
					message.role === "user"
						? {
								message: { ...message, details: { invalid: 2n } },
							}
						: undefined,
				);
			},
		],
	});
	const response = await host.request({ type: "prompt", message: "unsaved" });
	expect(response).toMatchObject({ command: "prompt" });
	const end = await host.waitFor((event) => event.type === "message_end" && event.message.role === "user");
	expect(parseOutput(JSON.stringify(end))).toMatchObject({ uncommitted: true, message: { role: "user" } });
	expect(
		host.records.filter((event) => event.type === "entry_appended" && event.entry.type === "custom_message"),
	).toEqual([]);
	expect(await host.request({ type: "get_messages" })).toMatchObject({
		success: true,
		data: { messages: [expect.objectContaining({ role: "system" })] },
	});
});

it("resolves RPC custom UI without a result or a factory invocation", async () => {
	const results: unknown[] = [];
	const host = await rpcFixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", async (event, ctx) => {
					results.push(
						await ctx.ui.custom<string>(() => {
							throw new Error("RPC custom factory ran");
						}),
					);
				});
			},
		],
	});
	expect(await host.request({ type: "get_state" })).toMatchObject({ success: true });
	expect(results).toEqual([undefined]);
	expect(host.records.some(isDialog)).toBe(false);
});

it("hands a resource diagnostic to the CLI's error reporter as its location and message", async () => {
	// The CLI's reporter prints what it receives with String(), so an object would read "[object Object]".
	const reported: unknown[] = [];
	await rpcFixture([], {
		rpc: { reportError: (error) => reported.push(error) },
		seed: async (session) => {
			const directory = join(session.getCwd(), "skills", "broken");
			await mkdir(directory, { recursive: true });
			await writeFile(join(directory, "SKILL.md"), "---\nname: broken\n---\nNo description.\n");
		},
	});
	await vi.waitFor(() => expect(reported).toContainEqual(expect.stringContaining("description is required")));
	const line = reported.find((entry) => typeof entry === "string" && entry.includes("description is required"));
	expect(line).toContain(join("skills", "broken", "SKILL.md"));
	expect(reported.every((entry) => typeof entry === "string")).toBe(true);
});
