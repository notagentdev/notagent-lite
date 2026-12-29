import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { stopFailureKind } from "../../src/core/claude-hooks.ts";
import type { RuntimeEvent } from "../../src/core/index.ts";
import type { ToolDefinition } from "../../src/extensions/index.ts";
import type { ClaudeHook, ClaudeHookConfig, ClaudeHookEvent } from "../../src/hooks/index.ts";
import { fixture, required, text } from "./fixture.ts";

type Handler = ClaudeHook["handler"];
type Input = Record<string, unknown> & { hook_event_name: string };

const origin = { kind: "settings", source: "test/settings.json", anchor: "/" } as const;

/** The fixture shell runs commands as JavaScript, so a hook command is a script that sees its parsed input. */
function script(body: string): string {
	return `let text="";process.stdin.on("data",(part)=>text+=part).on("end",()=>{const input=JSON.parse(text);const fs=require("node:fs");fs.appendFileSync(input.cwd+"/hooks.log",text.trim()+"\\n");${body}})`;
}

function hook(event: ClaudeHookEvent, body = "", options: { matcher?: string; handler?: Partial<Handler> } = {}) {
	const handler = { type: "command", command: script(body), ...options.handler } as Handler;
	return { event, matcher: options.matcher, handler, origin } satisfies ClaudeHook;
}

const answer = (value: object) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))});`;
const specific = (event: string, fields: object) => answer({ hookSpecificOutput: { hookEventName: event, ...fields } });
const exit2 = (message: string) => `process.stderr.write(${JSON.stringify(message)});process.exitCode=2;`;
const config = (...hooks: ClaudeHook[]): ClaudeHookConfig => ({ hooks, files: [] });

async function inputs(cwd: string): Promise<Input[]> {
	const log = await readFile(join(cwd, "hooks.log"), "utf8").catch(() => "");
	return log
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Input);
}

function record(runtime: Awaited<ReturnType<typeof fixture>>["runtime"]) {
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => events.push(event));
	return {
		events,
		messages: () => events.flatMap((event) => (event.type === "hook_message" ? [event.message] : [])),
	};
}

const declared = (event: string, matcher?: string) => ({
	[event]: [{ matcher, hooks: [{ type: "command", command: script("") }] }],
});
const saveHooks = (agentDir: string, hooks: object) =>
	writeFile(join(agentDir, "settings.json"), `// our settings allow comments\n${JSON.stringify({ hooks })}`);

async function agentDirectory(hooks: object): Promise<string> {
	const { cwd } = await fixture();
	await saveHooks(cwd, hooks);
	return cwd;
}

/** Adds the skill `demo` with these hooks. */
async function skill({ cwd, runtime }: Awaited<ReturnType<typeof fixture>>, hooks: object): Promise<void> {
	const directory = join(cwd, "skills", "demo");
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, "SKILL.md"),
		`---\nname: demo\ndescription: A demo\nhooks: ${JSON.stringify(hooks)}\n---\nDo it.\n`,
	);
	await runtime.resourceLoader.reload();
}

const call = (name: string, args: Record<string, string>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const lastText = (context: Context) => text(context.messages.at(-1));
const allText = (context: Context) => context.messages.map(text).join("\n");

it("runs the events of a turn in order with Claude Code names and fields", async () => {
	const events: ClaudeHookEvent[] = [
		"SessionStart",
		"UserPromptSubmit",
		"PreToolUse",
		"PostToolUse",
		"PostToolBatch",
		"Stop",
		"SessionEnd",
	];
	const f = await fixture([call("write", { path: "a.txt", content: "hello" }), fauxAssistantMessage("done")], {
		claudeHooks: config(...events.map((event) => hook(event))),
	});
	await f.runtime.prompt("go");
	await f.runtime.waitForIdle();
	await f.runtime.dispose();
	const seen = await inputs(f.cwd);
	expect(seen.map((input) => input.hook_event_name)).toEqual(events);
	const [start, submit, pre, post, batch, stop, end] = seen;
	const cwd = f.session.getCwd();
	expect(start).toMatchObject({ source: "startup", cwd, session_id: f.session.getSessionId() });
	expect(submit).toMatchObject({ prompt: "go", prompt_id: expect.any(String) });
	const written = { tool_name: "Write", tool_input: { file_path: join(cwd, "a.txt"), content: "hello" } };
	expect(pre).toMatchObject({ ...written, tool_use_id: expect.any(String), permission_mode: "bypassPermissions" });
	expect(post).toMatchObject({ ...written, tool_use_id: pre?.tool_use_id, duration_ms: expect.any(Number) });
	expect(batch).toMatchObject({ tool_calls: [{ ...written, tool_response: expect.anything() }] });
	expect(stop).toMatchObject({ stop_hook_active: false, last_assistant_message: "done", background_tasks: [] });
	expect(end).toMatchObject({ reason: "prompt_input_exit" });
});

it("denies a tool call and lets the turn go on", async () => {
	let result = "";
	const f = await fixture(
		[
			call("write", { path: "a.txt", content: "x" }),
			(context) => {
				result = lastText(context);
				return fauxAssistantMessage("ok");
			},
		],
		{ claudeHooks: config(hook("PreToolUse", exit2("not here"), { matcher: "Write" })) },
	);
	await f.runtime.prompt("go");
	expect(result).toContain("PreToolUse:Write hook error:");
	expect(result).toContain("not here");
	await expect(readFile(join(f.cwd, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("runs a call with the input that a hook changed", async () => {
	const body = `process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",updatedInput:{...input.tool_input,content:"changed"}}}));`;
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("ok")], {
		claudeHooks: config(hook("PreToolUse", body)),
	});
	await f.runtime.prompt("go");
	expect(await readFile(join(f.cwd, "a.txt"), "utf8")).toBe("changed");
});

it("reports the executed arguments to PostToolBatch and keeps the original call in the session", async () => {
	const update = specific("PreToolUse", { updatedInput: { file_path: "changed.txt", content: "updated" } });
	const original = { path: "original.txt", content: "original" };
	const f = await fixture([call("write", original), fauxAssistantMessage("ok")], {
		claudeHooks: config(hook("PreToolUse", update), hook("PostToolUse"), hook("PostToolBatch")),
	});
	await f.runtime.prompt("go");
	const [, post, batch] = await inputs(f.cwd);
	expect(await readFile(join(f.cwd, "changed.txt"), "utf8")).toBe("updated");
	expect(post?.tool_input).toEqual({ file_path: join(f.session.getCwd(), "changed.txt"), content: "updated" });
	expect(batch).toMatchObject({ tool_calls: [{ tool_use_id: post?.tool_use_id, tool_input: post?.tool_input }] });
	expect(f.runtime.messages.find(({ role }) => role === "assistant")).toMatchObject({
		content: [{ type: "toolCall", arguments: original }],
	});
});

it("ends the turn after the call when a hook returns continue false", async () => {
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("never")], {
		claudeHooks: config(hook("PreToolUse", answer({ continue: false, stopReason: "enough" })), hook("Stop")),
	});
	const { messages } = record(f.runtime);
	await f.runtime.prompt("go");
	expect(await readFile(join(f.cwd, "a.txt"), "utf8")).toBe("x");
	expect(f.faux.state.callCount).toBe(1);
	expect(messages()).toContainEqual(expect.stringContaining("enough"));
	expect((await inputs(f.cwd)).map((input) => input.hook_event_name)).toEqual(["PreToolUse"]);
});

const ask = hook(
	"PreToolUse",
	specific("PreToolUse", { permissionDecision: "ask", permissionDecisionReason: "sure?" }),
);

it("denies a call that a hook wants confirmed when there is no user interface", async () => {
	const f = await fixture([call("write", { path: "a.txt", content: "x" })], { claudeHooks: config(ask) });
	await f.runtime.prompt("go");
	expect(text(f.runtime.messages.at(-1) as never)).toContain("sure?");
	await expect(readFile(join(f.cwd, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("lets PermissionRequest hooks answer for the user", async () => {
	const allow = hook("PermissionRequest", specific("PermissionRequest", { decision: { behavior: "allow" } }));
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("ok")], {
		claudeHooks: config(ask, allow),
	});
	await f.runtime.prompt("go");
	expect(await readFile(join(f.cwd, "a.txt"), "utf8")).toBe("x");
	const request = (await inputs(f.cwd)).find((input) => input.hook_event_name === "PermissionRequest");
	expect(request).toMatchObject({ tool_name: "Write" });
	expect(request).not.toHaveProperty("tool_use_id");
});

it("interrupts the turn when a PermissionRequest hook asks for it", async () => {
	const decision = { behavior: "deny", message: "no", interrupt: true };
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("never")], {
		claudeHooks: config(ask, hook("PermissionRequest", specific("PermissionRequest", { decision })), hook("Interrupt")),
	});
	await f.runtime.prompt("go").catch(() => undefined);
	await f.runtime.waitForIdle();
	expect(f.faux.state.callCount).toBe(1);
	await vi.waitFor(async () =>
		expect((await inputs(f.cwd)).at(-1)).toMatchObject({
			hook_event_name: "Interrupt",
			source: "system",
			reason: "permission_denied",
		}),
	);
});

it("gives PostToolUse context and replaced output to the model", async () => {
	let sent = "";
	const f = await fixture(
		[
			call("bash", { command: 'process.stdout.write("secret")' }),
			(context) => {
				sent = allText(context);
				return fauxAssistantMessage("ok");
			},
		],
		{
			claudeHooks: config(
				hook(
					"PostToolUse",
					specific("PostToolUse", {
						additionalContext: "look closer",
						updatedToolOutput: { stdout: "masked", stderr: "", interrupted: false, isImage: false },
					}),
					{ matcher: "Bash" },
				),
			),
		},
	);
	await f.runtime.prompt("go");
	expect(sent).toContain("masked");
	expect(sent).not.toMatch(/^secret/m);
	expect(sent).toContain("look closer");
});

it("reports a failed command to PostToolUseFailure", async () => {
	const f = await fixture([call("bash", { command: "process.exit(3)" }), fauxAssistantMessage("ok")], {
		claudeHooks: config(hook("PostToolUseFailure"), hook("PostToolUse")),
	});
	await f.runtime.prompt("go");
	const seen = await inputs(f.cwd);
	expect(seen).toHaveLength(1);
	expect(seen[0]).toMatchObject({ hook_event_name: "PostToolUseFailure", is_interrupt: false });
	expect(String(seen[0]?.error).split("\n")[0]).toBe("Exit code 3");
});

it("continues the turn while Stop hooks block and gives up after eight times", async () => {
	const sent: string[] = [];
	const f = await fixture(
		Array.from({ length: 12 }, () => (context: Context) => {
			sent.push(lastText(context));
			return fauxAssistantMessage("done");
		}),
		{ claudeHooks: config(hook("Stop", answer({ decision: "block", reason: "tests are missing" }))) },
	);
	await f.runtime.prompt("go");
	expect(f.faux.state.callCount).toBe(9);
	expect(sent[1]).toContain("tests are missing");
	const active = (await inputs(f.cwd)).map((input) => input.stop_hook_active);
	expect(active).toEqual([false, ...Array(8).fill(true)]);
});

it("blocks a prompt and adds context to another", async () => {
	const body = `if(input.prompt==="bad"){${exit2("rejected")}}else process.stdout.write("today is monday");`;
	let sent = "";
	const f = await fixture(
		[
			(context) => {
				sent = allText(context);
				return fauxAssistantMessage("ok");
			},
		],
		{ claudeHooks: config(hook("UserPromptSubmit", body)) },
	);
	await expect(f.runtime.prompt("bad")).rejects.toThrow(/rejected\n\nOriginal prompt: bad/);
	expect(f.faux.state.callCount).toBe(0);
	await f.runtime.prompt("good");
	expect(sent).toContain("today is monday");
	expect(sent).not.toContain("bad");
});

it("runs UserPromptExpansion for a skill command and then the hooks of the skill", async () => {
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("ok")], {
		claudeHooks: config(hook("UserPromptSubmit"), hook("UserPromptExpansion", "", { matcher: "demo" })),
	});
	await skill(f, declared("PreToolUse", "Write"));
	await f.runtime.prompt("/skill:demo now");
	const seen = await inputs(f.cwd);
	expect(seen.map((input) => input.hook_event_name)).toEqual(["UserPromptSubmit", "UserPromptExpansion", "PreToolUse"]);
	expect(seen[0]).toMatchObject({ prompt: "/skill:demo now" });
	expect(seen[1]).toMatchObject({ expansion_type: "slash_command", command_name: "demo", command_args: "now" });
});

it("gives SessionStart context to the first prompt and its environment file to shell commands", async () => {
	const body = `fs.appendFileSync(process.env.CLAUDE_ENV_FILE,"globalThis.answer=42;\\n");process.stdout.write("branch is main");`;
	const sent: string[] = [];
	const f = await fixture(
		[
			(context) => {
				sent.push(allText(context));
				return call("bash", { command: "process.stdout.write(String(globalThis.answer))" });
			},
			(context) => {
				sent.push(lastText(context));
				return fauxAssistantMessage("ok");
			},
		],
		{ claudeHooks: config(hook("SessionStart", body, { matcher: "startup" })) },
	);
	await f.runtime.prompt("go");
	expect(sent[0]).toContain("branch is main");
	expect(sent[1]).toBe("42");
});

it("reports SessionEnd and a cleared SessionStart for a new session, and keeps hooks quiet on reload", async () => {
	const agentDir = await agentDirectory({ ...declared("SessionStart"), ...declared("SessionEnd") });
	const f = await fixture([], { agentDir, persist: true });
	await f.runtime.sessionReady();
	await f.runtime.reload();
	await f.runtime.newSession();
	await f.runtime.sessionReady();
	const seen = await inputs(f.cwd);
	expect(seen.map((input) => [input.hook_event_name, input.source ?? input.reason])).toEqual([
		["SessionStart", "startup"],
		["SessionEnd", "clear"],
		["SessionStart", "clear"],
	]);
	expect(seen[2]?.session_id).not.toBe(seen[0]?.session_id);
});

it("lets hooks block a compaction, or add instructions and see the summary", async () => {
	const block = `if(input.custom_instructions==="no"){${exit2("keep it")}}else process.stdout.write("keep file names");`;
	let request = "";
	const f = await fixture(
		[
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			(context) => {
				request = allText(context);
				return fauxAssistantMessage("the summary");
			},
		],
		{
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			claudeHooks: config(
				hook("PreCompact", block, { matcher: "manual" }),
				hook("PostCompact"),
				hook("SessionStart", 'process.stdout.write("after compaction")', { matcher: "compact" }),
			),
		},
	);
	await f.runtime.prompt("first ".repeat(50));
	await f.runtime.prompt("second ".repeat(50));
	const { messages } = record(f.runtime);
	await expect(f.runtime.compact("no")).rejects.toThrow("Compaction cancelled");
	expect(messages()).toEqual([expect.stringContaining("keep it")]);
	await f.runtime.compact("please");
	expect(request).toContain("keep file names");
	const seen = await inputs(f.cwd);
	expect(seen.map((input) => input.hook_event_name)).toEqual([
		"PreCompact",
		"PreCompact",
		"PostCompact",
		"SessionStart",
	]);
	expect(seen[2]).toMatchObject({ trigger: "manual", compact_summary: expect.stringContaining("the summary") });
	expect(f.runtime.messages.map((message) => JSON.stringify(message)).join()).toContain("after compaction");
});

it("refuses a model switch and gives context for an accepted one", async () => {
	const models = [{ id: "small" }, { id: "large" }, { id: "secret" }];
	const pre = specific("PreModelSwitch", { permissionDecision: "deny", permissionDecisionReason: "too expensive" });
	let sent = "";
	const f = await fixture(
		[
			(context) => {
				sent = allText(context);
				return fauxAssistantMessage("ok");
			},
		],
		{
			models,
			claudeHooks: config(
				hook("PreModelSwitch", pre, { matcher: "secret" }),
				hook("PostModelSwitch", 'process.stdout.write("now on "+input.to_model)'),
			),
		},
	);
	const pick = (id: string) => required(f.models.getModel("runtime-test", id));
	await expect(f.runtime.setModel(pick("secret"))).rejects.toThrow(/too expensive/);
	expect(f.runtime.model?.id).toBe("small");
	await f.runtime.setModel(pick("large"), { source: "picker" });
	await f.runtime.prompt("go");
	expect(sent).toContain("now on large");
	expect((await inputs(f.cwd)).at(-1)).toMatchObject({ from_model: "small", to_model: "large", source: "picker" });
});

it("asks a model for a prompt hook and lets an agent hook read files", async () => {
	const prompts: string[] = [];
	const f = await fixture(
		[
			fauxAssistantMessage("done"),
			(context) => {
				prompts.push(lastText(context));
				return fauxAssistantMessage('{"ok": false, "reason": "no tests"}');
			},
			fauxAssistantMessage("done again"),
			fauxAssistantMessage('{"ok": true}'),
		],
		{
			claudeHooks: config({ ...hook("Stop"), handler: { type: "prompt", prompt: "Are there tests? $ARGUMENTS" } }),
		},
	);
	await f.runtime.prompt("go");
	expect(prompts[0]).toContain("Are there tests?");
	expect(prompts[0]).toContain('"hook_event_name":"Stop"');
	expect(JSON.stringify(f.runtime.messages)).toContain("no tests");
	expect(f.faux.state.callCount).toBe(4);

	let evidence = "";
	const agent = await fixture(
		[
			fauxAssistantMessage("done"),
			call("read", { path: "proof.txt" }),
			(context) => {
				evidence = lastText(context);
				return fauxAssistantMessage('{"ok": true}');
			},
		],
		{ claudeHooks: config({ ...hook("Stop"), handler: { type: "agent", prompt: "Check proof.txt" } }) },
	);
	await writeFile(join(agent.cwd, "proof.txt"), "all green");
	await agent.runtime.prompt("go");
	expect(evidence).toContain("all green");
	expect(agent.faux.state.callCount).toBe(3);
});

it("calls an MCP tool for an mcp_tool hook and names the server of an MCP tool call", async () => {
	const called: unknown[] = [];
	const parameters = Type.Object({ note: Type.String() });
	const tool: ToolDefinition<typeof parameters> = {
		name: "mcp__memory__store",
		label: "memory/store",
		description: "Store a note",
		parameters,
		mcpServer: { name: "memory", source: "project" },
		execute: async (...[, params]) => {
			called.push(params);
			return { content: [{ type: "text", text: "stored" }], details: {} };
		},
	};
	const f = await fixture([call("mcp__memory__store", { note: "a" }), fauxAssistantMessage("ok")], {
		customTools: [tool],
		claudeHooks: config(hook("PreToolUse", "", { matcher: "mcp__memory__.*" }), {
			...hook("Stop"),
			handler: {
				type: "mcp_tool",
				server: "memory",
				tool: "store",
				input: { note: ["$", "{last_assistant_message}"].join("") },
			},
		}),
	});
	await f.runtime.prompt("go");
	expect(called).toEqual([{ note: "a" }, { note: "ok" }]);
	expect((await inputs(f.cwd))[0]).toMatchObject({
		tool_name: "mcp__memory__store",
		mcp_server: { name: "memory", source: "project" },
	});
});

it("wakes an idle session when an asyncRewake hook exits with code 2", async () => {
	let sent = "";
	const f = await fixture(
		[
			fauxAssistantMessage("done"),
			(context) => {
				sent = lastText(context);
				return fauxAssistantMessage("seen");
			},
		],
		{
			claudeHooks: config(
				hook("UserPromptSubmit", `setTimeout(()=>{${exit2("the build broke")}},200)`, {
					handler: { asyncRewake: true },
				}),
			),
		},
	);
	await f.runtime.prompt("go");
	await vi.waitFor(() => expect(sent).toContain("the build broke"), { timeout: 5_000 });
	await f.runtime.waitForIdle();
});

it("reports watched files and takes over changed hooks", async () => {
	const agentDir = await agentDirectory({ ...declared("ConfigChange"), ...declared("FileChanged", ".env") });
	const g = await fixture([], { agentDir });
	expect(g.runtime.claudeHooks.map(({ event }) => event)).toEqual(["ConfigChange", "FileChanged"]);
	await g.runtime.sessionReady();
	await writeFile(join(g.cwd, ".env"), "A=1");
	await vi.waitFor(
		async () => expect((await inputs(g.cwd)).at(-1)).toMatchObject({ hook_event_name: "FileChanged", event: "add" }),
		{ timeout: 5_000 },
	);
	await saveHooks(agentDir, declared("Stop"));
	await vi.waitFor(() => expect(g.runtime.claudeHooks.map(({ event }) => event)).toEqual(["Stop"]), {
		timeout: 5_000,
	});
	expect((await inputs(g.cwd)).at(-1)).toMatchObject({ hook_event_name: "ConfigChange", source: "user_settings" });
});

it("matches literal FileChanged paths in subdirectories", async () => {
	const agentDir = await agentDirectory(declared("FileChanged", "other.txt|dir/demo[1].txt"));
	const f = await fixture([], { agentDir });
	await f.runtime.sessionReady();
	await mkdir(join(f.cwd, "dir"));
	const path = join(f.session.getCwd(), "dir", "demo[1].txt");
	await writeFile(path, "hello");
	await vi.waitFor(
		async () =>
			expect(await inputs(f.cwd)).toContainEqual(
				expect.objectContaining({ hook_event_name: "FileChanged", file_path: path }),
			),
		{ timeout: 5_000 },
	);
});

it("watches files named by an activated skill immediately, without a reload", async () => {
	const f = await fixture([fauxAssistantMessage("ok")]);
	await skill(f, declared("FileChanged", "demo.txt"));
	await f.runtime.prompt("/skill:demo now");
	const path = join(f.session.getCwd(), "demo.txt");
	await writeFile(path, "hello");
	await vi.waitFor(
		async () =>
			expect(await inputs(f.cwd)).toContainEqual(
				expect.objectContaining({ hook_event_name: "FileChanged", file_path: path }),
			),
		{ timeout: 5_000 },
	);
});

it("keeps a ConfigChange veto across another file's approval and reload until a new edit is approved", async () => {
	const check = script(
		`if(input.file_path.endsWith("settings.json") && fs.readFileSync(input.file_path,"utf8").includes("Stop")){${exit2("refused")}}`,
	);
	const agentDir = await agentDirectory({
		...declared("PreToolUse"),
		ConfigChange: [{ hooks: [{ type: "command", command: check }] }],
	});
	const f = await fixture([], { agentDir });
	const active = () => f.runtime.claudeHooks.map(({ event }) => event);
	await f.runtime.sessionReady();
	await saveHooks(agentDir, declared("Stop"));
	await vi.waitFor(async () => expect((await inputs(f.cwd)).at(-1)?.file_path).toBe(join(agentDir, "settings.json")), {
		timeout: 5_000,
	});
	await writeFile(join(agentDir, "hooks.json"), JSON.stringify({ hooks: declared("UserPromptSubmit") }));
	const accepted = ["UserPromptSubmit", "PreToolUse", "ConfigChange"];
	await vi.waitFor(() => expect(active()).toEqual(accepted), { timeout: 5_000 });
	await f.runtime.reload();
	expect(active()).toEqual(accepted);
	await saveHooks(agentDir, declared("PostToolUse"));
	await vi.waitFor(() => expect(active()).toEqual(["UserPromptSubmit", "PostToolUse"]), { timeout: 5_000 });
});

it("reports a broken settings file in the running session and keeps its hooks until it is repaired", async () => {
	const agentDir = await agentDirectory(declared("PreToolUse"));
	const g = await fixture([], { agentDir });
	const { events } = record(g.runtime);
	const active = () => g.runtime.claudeHooks.map(({ event }) => event);
	const reports = () => events.filter(({ type }) => type === "hook_load_diagnostic");
	await g.runtime.sessionReady();
	await writeFile(join(agentDir, "settings.json"), '{"hooks": {');
	await vi.waitFor(() => expect(reports()).toHaveLength(1), { timeout: 5_000 });
	expect(reports()).toMatchObject([
		{ diagnostic: { source: join(agentDir, "settings.json"), message: expect.stringContaining("Cannot read hooks") } },
	]);
	expect(active()).toEqual(["PreToolUse"]);
	await writeFile(join(agentDir, "hooks.json"), JSON.stringify({ hooks: declared("PostToolUse") }));
	await vi.waitFor(() => expect(active()).toEqual(["PostToolUse", "PreToolUse"]), { timeout: 5_000 });
	await g.runtime.reload();
	expect(active()).toEqual(["PostToolUse", "PreToolUse"]);
	await saveHooks(agentDir, declared("Stop"));
	await vi.waitFor(() => expect(active()).toEqual(["PostToolUse", "Stop"]), { timeout: 5_000 });
});

it("retains a native guard on reload until a broken hooks.json is repaired", async () => {
	const agentDir = await agentDirectory({});
	const file = join(agentDir, "hooks.json");
	const native = { event: "PreToolUse", command: script(exit2("native")), timeout_ms: 5_000 };
	await writeFile(file, JSON.stringify([native]));
	const g = await fixture([call("write", { path: "blocked", content: "x" })], { agentDir });
	await g.runtime.sessionReady();
	await writeFile(file, "[");
	await g.runtime.reload();
	await g.runtime.prompt("write");
	await expect(readFile(join(g.cwd, "blocked"))).rejects.toMatchObject({ code: "ENOENT" });
	await writeFile(file, "[]");
	await g.runtime.reload();
	g.faux.appendResponses([call("write", { path: "allowed", content: "y" }), fauxAssistantMessage("ok")]);
	await g.runtime.prompt("write");
	expect(await readFile(join(g.cwd, "allowed"), "utf8")).toBe("y");
});

it("loads native guards with a UTF-8 BOM and comments at startup and on reload", async () => {
	const agentDir = await agentDirectory({});
	const file = join(agentDir, "hooks.json");
	const guard = (reason: string) => JSON.stringify([{ event: "PreToolUse", command: script(exit2(reason)) }]);
	await writeFile(file, `\uFEFF${guard("first guard")}`);
	const write = call("write", { path: "blocked", content: "x" });
	const f = await fixture([write, write], { agentDir });
	await f.runtime.prompt("first");
	expect(text(f.runtime.messages.at(-1) as never)).toContain("first guard");
	await writeFile(file, `// comment\n/* another comment */${guard("new guard")}`);
	await f.runtime.reload();
	await f.runtime.prompt("second");
	expect(text(f.runtime.messages.at(-1) as never)).toContain("new guard");
	await expect(readFile(join(f.cwd, "blocked"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps a plugin guard on reload while its hooks file is unreadable and respects removal", async () => {
	const agentDir = await agentDirectory({});
	const plugin = join(agentDir, "plugin");
	const file = join(plugin, "hooks", "hooks.json");
	await mkdir(join(plugin, "hooks"), { recursive: true });
	await writeFile(file, JSON.stringify({ hooks: declared("PreToolUse") }));
	const f = await fixture([], { agentDir, settings: { claudeHooks: { plugins: [plugin] } } });
	const active = () => f.runtime.claudeHooks.map(({ event }) => event);
	await f.runtime.sessionReady();
	expect(active()).toEqual(["PreToolUse"]);
	await writeFile(file, '{"hooks":');
	await f.runtime.reload();
	expect(active()).toEqual(["PreToolUse"]);
	await writeFile(file, JSON.stringify({ hooks: declared("Stop") }));
	await f.runtime.reload();
	expect(active()).toEqual(["Stop"]);
	await writeFile(file, JSON.stringify({ hooks: {} }));
	await f.runtime.reload();
	expect(active()).toEqual([]);
});

it("takes over the first hook that is added during a session, also after the last one was removed", async () => {
	const agentDir = await agentDirectory({});
	const g = await fixture([], { agentDir });
	const active = () => g.runtime.claudeHooks.map(({ event }) => event);
	await g.runtime.sessionReady();
	for (const event of ["Stop", undefined, "PreToolUse"]) {
		await saveHooks(agentDir, event ? declared(event) : {});
		await vi.waitFor(() => expect(active()).toEqual(event ? [event] : []), { timeout: 5_000 });
	}
});

it("keeps every hook of a skill over a reload", async () => {
	const agentDir = await agentDirectory({});
	const g = await fixture([fauxAssistantMessage("ok")], { agentDir });
	await skill(g, { ...declared("PreToolUse"), ...declared("PostToolUse"), ...declared("Stop") });
	await g.runtime.prompt("/skill:demo now");
	const active = () => g.runtime.claudeHooks.map(({ event }) => event);
	expect(active()).toEqual(["PreToolUse", "PostToolUse", "Stop"]);
	await g.runtime.reload();
	expect(active()).toEqual(["PreToolUse", "PostToolUse", "Stop"]);
});

it("turns skill and native hooks off and on again when disableAllHooks changes in the running session", async () => {
	const agentDir = await agentDirectory({});
	const native = { event: "PreToolUse", command: script(exit2("native")), source: "x", timeout_ms: 5_000 } as const;
	const write = (path: string) => call("write", { path, content: "x" });
	const ok = fauxAssistantMessage("ok");
	// A native hook that denies a call ends the turn, so no reply follows the first and the last call.
	const g = await fixture([ok, write("a.txt"), write("b.txt"), ok, write("c.txt")], { agentDir, hooks: [native] });
	await skill(g, declared("Stop"));
	await g.runtime.prompt("/skill:demo now");
	const written = (path: string) =>
		readFile(join(g.cwd, path)).then(
			() => true,
			() => false,
		);
	await g.runtime.prompt("a");
	expect(await written("a.txt")).toBe(false);
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ disableAllHooks: true }));
	await vi.waitFor(() => expect(g.runtime.claudeHooks).toEqual([]), { timeout: 5_000 });
	await g.runtime.prompt("b");
	expect(await written("b.txt")).toBe(true);
	await writeFile(join(agentDir, "settings.json"), "{}");
	await vi.waitFor(() => expect(g.runtime.claudeHooks).toHaveLength(1), { timeout: 5_000 });
	await g.runtime.prompt("c");
	expect(await written("c.txt")).toBe(false);
});

it("gives a completed message to MessageDisplay hooks once", async () => {
	const body = `process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:input.delta.toUpperCase()}}));`;
	const f = await fixture([fauxAssistantMessage("hello")], { claudeHooks: config(hook("MessageDisplay", body)) });
	await f.runtime.prompt("go");
	const last = required(f.runtime.messages.findLast(({ role }) => role === "assistant"));
	expect(await f.runtime.displayedText(last)).toBe("HELLO");
	expect(text(last as never)).toBe("hello");
	const seen = await inputs(f.cwd);
	expect(seen).toHaveLength(1);
	expect(seen[0]).toMatchObject({ index: 0, final: true, delta: "hello" });
});

it("turns off all hooks with disableAllHooks", async () => {
	const native = { event: "PreToolUse", command: script(exit2("native")), source: "x", timeout_ms: 5_000 } as const;
	const f = await fixture([call("write", { path: "a.txt", content: "x" }), fauxAssistantMessage("ok")], {
		hooks: [native],
		claudeHooks: { hooks: [], files: [], disabled: true },
	});
	await f.runtime.prompt("go");
	expect(await readFile(join(f.cwd, "a.txt"), "utf8")).toBe("x");
});

it.each([
	["429 Too Many Requests", "rate_limit"],
	["529 overloaded_error", "server_error"],
	["401 invalid x-api-key", "authentication_failed"],
	["Your credit balance is too low", "billing_error"],
	["404 model: claude-x not found", "model_not_found"],
	["400 invalid_request_error", "invalid_request"],
	["socket hang up", "unknown"],
])("classifies %s as %s", (message, kind) => {
	expect(stopFailureKind(message)).toBe(kind);
});
