import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { defineTool } from "../../../src/extensions/index.ts";
import { maxRpcFrameBytes } from "../../../src/modes/rpc/jsonl.ts";
import type { RpcExtensionUIRequest, RpcResponse } from "../../../src/modes/rpc/protocol.ts";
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
	["SIGTERM", 143],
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
	const { request, waitFor, records, runtime, cwd, faux } = await rpcFixture([fauxAssistantMessage("answer")], {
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
	const html = join(cwd, "export.html");
	expect(await request({ type: "export_html", outputPath: html })).toMatchObject({ data: { path: html } });
	const document = await readFile(html, "utf8");
	expect(document).toContain("&lt;script&gt;user prompt&lt;/script&gt;");
	expect(document).toContain("answer");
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
