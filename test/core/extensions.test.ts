import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createNoopUI, defineTool } from "../../src/extensions/index.ts";
import type { HookDeclaration } from "../../src/hooks/index.ts";
import { fixture, required, text } from "./fixture.ts";

function sampleTool(
	execute = vi.fn(async () => ({
		content: [{ type: "text" as const, text: "original" }],
		details: { present: true },
		structuredContent: { present: true },
	})),
) {
	return defineTool({
		name: "sample",
		label: "Sample",
		description: "Run the sample",
		parameters: Type.Object({}),
		execute,
	});
}
function call(name = "sample", id = "call") {
	return fauxAssistantMessage(fauxToolCall(name, {}, { id }));
}
function hook(event: HookDeclaration["event"], command: string): HookDeclaration {
	return { event, command, source: "test hook", timeout_ms: 2000 };
}

it("gates tool calls in extensions before hooks and rewrites successful results using key presence", async () => {
	const tool = sampleTool();
	const { runtime, payloads } = await fixture(
		[call("sample", "blocked"), call("sample", "allowed"), fauxAssistantMessage("done")],
		{
			customTools: [tool],
			payload: true,
			hooks: [
				hook(
					"PreToolUse",
					'if (JSON.parse(require("node:fs").readFileSync(0, "utf8")).tool_call_id === "blocked") console.log("unexpected")',
				),
			],
			extensions: [
				(pi) => {
					pi.on("tool_call", ({ toolCallId }) =>
						toolCallId === "blocked" ? { block: true, reason: "extension refused" } : undefined,
					);
					pi.on("tool_result", () => ({
						content: [{ type: "text", text: "rewritten" }],
						details: undefined,
						structuredContent: null,
					}));
				},
			],
		},
	);
	const outcomes: unknown[] = [];
	runtime.subscribe((event) => {
		if (event.type === "tool_execution_end") outcomes.push(event.result);
	});
	await runtime.prompt("try twice");
	expect(tool.execute).toHaveBeenCalledTimes(1);
	expect(outcomes[0]).toMatchObject({ isError: true, content: [{ text: "extension refused" }] });
	expect(outcomes[1]).toMatchObject({ details: undefined, structuredContent: null });
	expect(payloads[2]?.map(text)).toContain("rewritten");
});

it("applies the same tool pipeline to nested calls and identifies their parent", async () => {
	const tool = sampleTool();
	const parent = defineTool({
		name: "parent",
		label: "Parent",
		description: "Call sample",
		parameters: Type.Object({}),
		async execute(id, args, signal, update, context) {
			const { result } = await context.executeTool("sample", args, { signal });
			update?.(result);
			return { ...result, details: { id } };
		},
	});
	const { runtime, payloads } = await fixture([call("parent", "parent-id"), fauxAssistantMessage("done")], {
		payload: true,
		customTools: [tool, parent],
		extensions: [
			(pi) => {
				pi.on("tool_result", (event) =>
					event.parentToolCallId === "parent-id" ? { content: [{ type: "text", text: "nested rewrite" }] } : undefined,
				);
			},
		],
	});
	const nestedEvents: string[] = [];
	runtime.subscribe((event) => {
		if ("parentToolCallId" in event && event.parentToolCallId === "parent-id") nestedEvents.push(event.type);
	});
	await runtime.prompt("nested");
	expect(nestedEvents).toEqual(["tool_execution_start", "tool_execution_end"]);
	expect(payloads[1]?.map(text)).toContain("nested rewrite");
});

it("transforms and handles input, then runs both context phases and restores the base prompt after settlement", async () => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("done")], {
		payload: true,
		extensions: [
			(pi) => {
				pi.on("input", ({ text }) =>
					text === "skip" ? { action: "handled" } : { action: "transform", text: "transformed" },
				);
				pi.on("before_agent_start", () => ({ systemPrompt: "run-only system" }));
				pi.on("context", ({ messages }) => ({
					messages: messages.map((message) =>
						message.role === "user" ? { ...message, content: "request only" } : message,
					),
				}));
				pi.on("context_with_system", ({ messages }) => ({
					messages: messages.map((message) =>
						message.role === "system" ? { ...message, content: `${message.content} + full context` } : message,
					),
				}));
			},
		],
	});
	const base = runtime.systemPrompt;
	await runtime.prompt("skip");
	expect(runtime.messages).toEqual([]);
	await runtime.prompt("normal");
	expect(payloads.map((messages) => messages.map(text))).toEqual([["run-only system", "request only"]]);
	expect(runtime.systemPrompt).toBe(base);
	expect(runtime.messages[0]).toMatchObject({
		role: "system",
		content: "",
		sections: { preamble: expect.any(String) },
	});
	expect(runtime.messages.filter((message) => message.role === "user").map(text)).toEqual(["transformed"]);
});

it("persists extension custom messages through message_end once for direct, deferred and next-turn deliveries", async () => {
	const { runtime, payloads } = await fixture([call(), fauxAssistantMessage("done"), fauxAssistantMessage("next")], {
		payload: true,
		customTools: [sampleTool()],
		extensions: [
			(pi) => {
				pi.on("tool_call", () => {
					pi.sendMessage({ display: true, customType: "deferred", content: "during" }, { triggerTurn: false });
				});
				pi.on("message_end", ({ message }) =>
					message.role === "custom" ? { message: { ...message, content: `replaced ${message.content}` } } : undefined,
				);
			},
		],
	});
	await runtime.sendCustomMessage({ display: true, customType: "immediate", content: "direct" });
	await runtime.sendCustomMessage({ display: true, customType: "next", content: "fresh" }, { deliverAs: "nextTurn" });
	await runtime.prompt("first");
	await runtime.prompt("second");
	const custom = runtime.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
	expect(custom.map(({ content }) => content)).toEqual(["replaced direct", "replaced fresh", "replaced during"]);
	expect(payloads[0]?.map(text)).not.toContain("replaced during");
	expect(payloads[1]?.map(text)).toContain("replaced during");
});

it("blocks a prompt before it reaches the journal and persists accepted hook context exactly once", async () => {
	const { runtime, payloads, faux } = await fixture([fauxAssistantMessage("answer")], {
		payload: true,
		hooks: [
			hook(
				"UserPromptSubmit",
				`
			const payload = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
			if (payload.prompt === "deny") console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "refused prompt" } }));
			else console.log("context from hook");
		`,
			),
		],
	});
	await expect(runtime.prompt("deny")).rejects.toThrow("refused prompt");
	expect(runtime.sessionManager.getEntries()).toEqual([]);
	expect(faux.state.callCount).toBe(0);
	await runtime.prompt("allowed");
	const context = required(runtime.sessionManager.getEntries().find((entry) => entry.type === "custom_message"));
	expect(context).toMatchObject({ type: "custom_message", customType: "hook_context", display: false });
	expect(payloads[0]?.map(text)).toContain(
		'<hook_context>\n<hook_result event="UserPromptSubmit" declaration="1">\ncontext from hook\n</hook_result>\n</hook_context>',
	);
});

it("denies tool hooks and obtains an ask verdict through the bound UI", async () => {
	const denied = sampleTool();
	const a = await fixture([call(), fauxAssistantMessage("done")], {
		customTools: [denied],
		hooks: [
			hook("PreToolUse", 'console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "refused tool" } }))'),
		],
	});
	await a.runtime.prompt("run");
	expect(denied.execute).not.toHaveBeenCalled();
	expect(a.faux.state.callCount).toBe(1);
	expect(a.runtime.messages.findLast(({ role }) => role === "toolResult")).toMatchObject({
		role: "toolResult",
		isError: true,
		content: [{ text: "refused tool" }],
	});

	const confirm = vi.fn(async () => true);
	const accepted = sampleTool();
	const b = await fixture([call(), fauxAssistantMessage("done")], {
		customTools: [accepted],
		mode: "rpc",
		ui: Object.assign(createNoopUI(), { confirm }),
		hooks: [
			hook("PreToolUse", 'console.log(JSON.stringify({ hook_output: { decision: "ask", reason: "please approve" } }))'),
		],
	});
	await b.runtime.prompt("run");
	expect(confirm).toHaveBeenCalledWith(
		"Allow tool execution?",
		"please approve",
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	expect(accepted.execute).toHaveBeenCalledTimes(1);
});

it("publishes hook diagnostics to the session event stream", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("answer")], {
		hooks: [hook("UserPromptSubmit", "process.exit(3)")],
	});
	const diagnostics: unknown[] = [];
	runtime.subscribe((event) => {
		if (event.type === "hook_diagnostic") diagnostics.push(event.diagnostic);
	});
	await runtime.prompt("start");
	expect(diagnostics).toEqual([expect.objectContaining({ event: "UserPromptSubmit", kind: "fault" })]);
});

it("records a ! command and excludes !! output, and supports the user_bash replacement", async () => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("done")], {
		payload: true,
		extensions: [
			(pi) => {
				pi.on("user_bash", ({ command }) =>
					command === "shortcut"
						? {
								result: { output: "handled by extension", exitCode: 0, cancelled: false, truncated: false },
							}
						: undefined,
				);
			},
		],
	});
	const chunks: string[] = [];
	expect(
		await runtime.executeUserShell('!process.stdout.write("visible")', (chunk) => chunks.push(chunk)),
	).toMatchObject({
		output: "visible",
		exitCode: 0,
	});
	expect(await runtime.executeUserShell('!!process.stdout.write("secret")')).toMatchObject({ output: "secret" });
	expect(await runtime.executeBash("shortcut")).toMatchObject({ output: "handled by extension" });
	await runtime.prompt("use shell output");
	expect(chunks.join("")).toBe("visible");
	const sent = payloads[0]?.map(text).join("\n");
	expect(sent).toContain("visible");
	expect(sent).toContain("handled by extension");
	expect(sent).not.toContain("secret");
	expect(runtime.messages.filter(({ role }) => role === "bashExecution")).toHaveLength(3);
});
