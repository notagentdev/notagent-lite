import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { HookDispatcher, type HookInvocation } from "../../src/hooks/index.ts";
import { finishedProcess, type ProcessHost, type ProcessOutcome, spawnOwned } from "../../src/process/index.ts";
import { backend, command, declaration, emit, workspace } from "./helpers.ts";

const cwd = workspace();
const tool = {
	event: "PreToolUse",
	tool_call_id: "call-2",
	tool_name: "write",
	tool_input: { nested: [1, null, true] },
} as const;
const prompt = { event: "UserPromptSubmit", prompt: "Expanded prompt" } as const;
const structured = (decision: string, reason?: string, context?: string) =>
	emit(JSON.stringify({ hook_output: { decision, reason, context } }));
const dispatcher = (...hooks: ReturnType<typeof declaration>[]) => new HookDispatcher({ hooks, backend, cwd: cwd() });

const payloads: readonly [HookInvocation, Record<string, unknown>][] = [
	[tool, { tool_call_id: "call-2", tool_name: "write", tool_input: { nested: [1, null, true] } }],
	[
		{
			...tool,
			event: "PostToolUse",
			content: [
				{ type: "text", text: "one" },
				{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
				{ type: "text", text: "two" },
			],
		},
		{
			tool_call_id: "call-2",
			tool_name: "write",
			tool_input: tool.tool_input,
			tool_response: { output: "one\ntwo", success: true },
		},
	],
	[
		{ ...tool, event: "PostToolUseFailure", tool_input: [], content: [{ type: "text", text: "a🌱".repeat(800) }] },
		{
			tool_call_id: "call-2",
			tool_name: "write",
			tool_input: {},
			tool_response: { output: `${"a🌱".repeat(666)}a…`, success: false, truncated: true },
		},
	],
	[prompt, { prompt: "Expanded prompt" }],
	[
		{ event: "UserPromptQueued", prompt: "Queued", queue: "follow_up", image_count: 2, queue_length: 3 },
		{ prompt: "Queued", queue: "follow_up", image_count: 2, queue_length: 3 },
	],
	[{ event: "TurnStarted", turn_number: 1 }, { turn_number: 1 }],
	[{ event: "Stop" }, { stop_hook_active: false }],
	[{ event: "StopFailure" }, { stop_hook_active: false }],
	[{ event: "Interrupt" }, { stop_hook_active: false }],
	[{ event: "SessionStart", source: "resume" }, { source: "resume" }],
	[{ event: "SessionEnd", reason: "quit" }, { reason: "quit" }],
	[
		{ event: "PreCompact", reason: "manual", custom_instructions: "Keep this" },
		{ trigger: "manual", reason: "manual", custom_instructions: "Keep this" },
	],
	[
		{ event: "PreCompact", reason: "threshold" },
		{ trigger: "auto", reason: "threshold", custom_instructions: "" },
	],
	[
		{ event: "PostCompact", reason: "overflow" },
		{ trigger: "auto", reason: "overflow" },
	],
	[
		{ event: "Notification", notification_type: "idle_prompt", message: "The turn was interrupted." },
		{ notification_type: "idle_prompt", message: "The turn was interrupted." },
	],
];

test.each(payloads)("Sends the exact payload fields for %j", async (invocation, eventFields) => {
	const hook = declaration(
		invocation.event,
		command("process.stdin.pipe(require('node:fs').createWriteStream('payload.json'));"),
	);
	const transcriptPath = join(cwd(), "transcript.jsonl");
	const dispatch = new HookDispatcher({ hooks: [hook], backend, cwd: cwd(), sessionId: "session-1", transcriptPath });
	expect(await dispatch.dispatch(invocation)).toMatchObject({ status: "completed", diagnostics: [] });
	const raw = await readFile(join(cwd(), "payload.json"), "utf8");
	expect(raw.endsWith("\n")).toBe(true);
	expect(JSON.parse(raw)).toEqual({
		session_id: "session-1",
		cwd: cwd(),
		transcript_path: transcriptPath,
		hook_event_name: invocation.event,
		...eventFields,
	});
});

test("Omits the transcript path and uses an empty session ID when there is no bound session", async () => {
	const hook = declaration(
		"Stop",
		command("process.stdin.pipe(require('node:fs').createWriteStream('payload.json'));"),
	);
	await dispatcher(hook).dispatch({ event: "Stop" });
	expect(JSON.parse(await readFile(join(cwd(), "payload.json"), "utf8"))).toEqual({
		session_id: "",
		cwd: cwd(),
		hook_event_name: "Stop",
		stop_hook_active: false,
	});
});

test("Selects exact tool names and wildcards per event and runs them sequentially", async () => {
	const record = (text: string) => command(`require('node:fs').appendFileSync('order', '${text}');`);
	const result = await dispatcher(
		declaration("PostToolUse", record("wrong-event")),
		declaration("PreToolUse", record("first"), { matcher: "read, , write" }),
		declaration("PreToolUse", record("wrong-glob"), { matcher: "wri*" }),
		declaration("PreToolUse", record("wrong-case"), { matcher: "Write" }),
		declaration("PreToolUse", record("second"), { matcher: "*" }),
		declaration("PreToolUse", record("third")),
	).dispatch(tool);
	expect(result).toEqual({ status: "completed", decision: "abstain", diagnostics: [] });
	expect(await readFile(join(cwd(), "order"), "utf8")).toBe("firstsecondthird");
});

test("Snapshots tool arguments once for the whole chain", async () => {
	const write = (file: string) =>
		declaration("PreToolUse", command(`process.stdin.pipe(require('node:fs').createWriteStream('${file}'));`));
	const tool_input = { original: true };
	const promise = dispatcher(write("a"), write("b")).dispatch({ ...tool, tool_input });
	tool_input.original = false;
	await promise;
	expect(await readFile(join(cwd(), "a"), "utf8")).toEqual(await readFile(join(cwd(), "b"), "utf8"));
	expect(JSON.parse(await readFile(join(cwd(), "b"), "utf8")).tool_input).toEqual({ original: true });
});

test("Preserves the first ask and the last allow in their respective chains", async () => {
	const hook = (decision: string, reason: string) => declaration("PreToolUse", structured(decision, reason));
	const ask = await dispatcher(
		hook("allow", "before"),
		hook("ask", "  first?  "),
		hook("ask", "second?"),
		hook("allow", "after"),
	).dispatch(tool);
	expect(ask).toMatchObject({ status: "completed", decision: "ask", reason: "first?" });
	const allow = await dispatcher(hook("allow", "first"), hook("allow", "last")).dispatch(tool);
	expect(allow).toMatchObject({ status: "completed", decision: "allow", reason: "last" });
});

test("Stops on the first denial even after allow and ask", async () => {
	const result = await dispatcher(
		declaration("PreToolUse", structured("allow")),
		declaration("PreToolUse", structured("ask")),
		declaration("PreToolUse", structured("deny", "  refused  ")),
		declaration("PreToolUse", emit("later", 2)),
	).dispatch(tool);
	expect(result).toEqual({ status: "completed", decision: "deny", reason: "refused", diagnostics: [] });
});

test("Reports an ordinary nonzero exit independently from its authored decision", async () => {
	const result = await dispatcher(
		declaration("PreToolUse", emit('{"hook_output":{"decision":"allow","reason":"explicit"}}', 3, "fault")),
	).dispatch(tool);
	expect(result).toMatchObject({
		status: "completed",
		decision: "allow",
		reason: "explicit",
		diagnostics: [{ kind: "fault", message: expect.stringContaining("exited with 3: fault") }],
	});
});

test.each([
	["structured reason", '{"hook_output":{"decision":"allow","reason":"guard"}}', "stderr", "guard"],
	["stderr", "  stdout\nmore", "\n stderr\nmore  ", "stderr"],
	["plain stdout", "  stdout\nmore", "", "stdout"],
	["exit status", '{"hook_output":{"decision":"allow"}}', "", "Hook exited with 2"],
])("Exit 2 refuses and uses %s as its reason", async (source, output, stderr, expected) => {
	const hook = declaration("PreToolUse", emit(output, 2, stderr));
	const result = await dispatcher(hook).dispatch(tool);
	expect(result).toEqual({
		status: "completed",
		decision: "deny",
		reason: source === "structured reason" ? expected : `${expected} (hook: ${hook.command})`,
		diagnostics: [],
	});
});

test("A timed-out structured allow still refuses and reports a fault", async () => {
	const timeout = process.platform === "win32" ? 1_000 : 500;
	const hook = declaration(
		"UserPromptSubmit",
		command('console.log(JSON.stringify({hook_output:{decision:"allow"}})); setInterval(() => {}, 1000);'),
		{ timeout_ms: timeout },
	);
	const result = await dispatcher(hook).dispatch(prompt);
	expect(result).toMatchObject({
		status: "completed",
		decision: "deny",
		reason: expect.stringContaining(`Hook timed out after ${timeout}ms`),
		diagnostics: [
			{
				kind: "fault",
				message: expect.stringContaining(`timed out after ${timeout}ms: {"hook_output":{"decision":"allow"}}`),
			},
		],
	});
});

test.each([
	"{broken",
	'{"decision":"allow"}',
	'{"hook_output":null}',
	'{"hook_output":[]}',
	'{"hook_output":{},"extra":1}',
	'{"hook_output":{"unknown":true}}',
	'{"hook_output":{"decision":"ALLOW"}}',
	'{"hook_output":{"reason":false}}',
	'{"hook_output":{"context":[]}}',
	'{"hook_output":{"decision":"deny","decision":"allow"}}',
	'{"hook_output":{},"hook_output":{}}',
	'{"hook_output":{"context":"\\uD800"}}',
	'{"hook_output":{}}\ntrailing log',
	`{"hook_output":{"context":"${"a".repeat(4_000)}"}}`,
])("Refuses and diagnoses malformed JSON-shaped output %s even on exit 2", async (output) => {
	const result = await dispatcher(declaration("PreToolUse", emit(output, 2))).dispatch(tool);
	expect(result).toMatchObject({
		status: "completed",
		decision: "deny",
		reason: expect.stringContaining("Hook produced invalid structured output"),
		diagnostics: [{ kind: "fault", event: "PreToolUse", level: "warning" }],
	});
});

test("Formats context from successful selected hooks by position, treating mixed logs as plain output", async () => {
	const result = await dispatcher(
		declaration("Stop", emit("not selected")),
		declaration("UserPromptSubmit", emit('  log\n{"hook_output":{"decision":"deny"}}  ')),
		declaration("UserPromptSubmit", emit("ignored", 1)),
		declaration("UserPromptSubmit", structured("allow", "  ", "  preserved <text>  ")),
		declaration("UserPromptSubmit", emit('{"hook_output":{"decision":null,"reason":null,"context":null}}')),
	).dispatch(prompt);
	expect(result).toMatchObject({
		status: "completed",
		decision: "allow",
		context: [
			"<hook_context>",
			'<hook_result event="UserPromptSubmit" declaration="1">',
			'log\n{"hook_output":{"decision":"deny"}}',
			"</hook_result>",
			"",
			'<hook_result event="UserPromptSubmit" declaration="3">',
			"preserved <text>",
			"</hook_result>",
			"</hook_context>",
		].join("\n"),
		diagnostics: [{ kind: "fault", message: expect.stringContaining("exited with 1: ignored") }],
	});
});

test("Refuses a prompt that asks for confirmation and discards earlier context", async () => {
	const result = await dispatcher(
		declaration("UserPromptSubmit", emit("earlier context")),
		declaration("UserPromptSubmit", structured("ask", "May I?")),
	).dispatch(prompt);
	expect(result).toEqual({
		status: "completed",
		decision: "deny",
		reason: "UserPromptSubmit hooks cannot request confirmation",
		diagnostics: [],
	});
});

test("Reports observational faults and ignored decisions while running every selected hook", async () => {
	const result = await dispatcher(
		declaration("StopFailure", emit("out", 2, "err\nmore")),
		declaration("StopFailure", command("setInterval(() => {}, 1000);"), { timeout_ms: 250 }),
		declaration("StopFailure", emit("{broken")),
		declaration("StopFailure", structured("deny", "irrelevant")),
		declaration("StopFailure", command("require('node:fs').writeFileSync('last', 'ran');")),
	).dispatch({ event: "StopFailure" });
	expect(result).toEqual({
		status: "completed",
		diagnostics: [
			expect.objectContaining({ kind: "fault", message: expect.stringContaining("exited with 2: err") }),
			expect.objectContaining({ kind: "fault", message: expect.stringContaining("timed out after 250ms") }),
			expect.objectContaining({ kind: "fault", message: expect.stringContaining("invalid structured output") }),
			expect.objectContaining({
				kind: "ignored-decision",
				message: "Hook event StopFailure does not support decisions; decision ignored",
			}),
		],
	});
	expect(await readFile(join(cwd(), "last"), "utf8")).toBe("ran");
});

test("A timed-out blocking hook refuses even when tree cleanup fails", async () => {
	let root: ChildProcess | undefined;
	const processHost: ProcessHost = {
		platform: "win32",
		env: {},
		spawn(file, args, options) {
			if (file === process.execPath) {
				root = spawn(file, args, options);
				return root;
			}
			return spawn(process.execPath, ["-e", "process.exit(128)"], options);
		},
	};
	const hook = declaration("UserPromptSubmit", "timeout", { timeout_ms: 15 });
	const dispatch = new HookDispatcher({
		hooks: [hook],
		cwd: cwd(),
		backend: {
			...backend,
			run: (script, options) =>
				spawnOwned(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], options, processHost),
		},
	});
	try {
		expect(await dispatch.dispatch(prompt)).toMatchObject({
			status: "completed",
			decision: "deny",
			reason: expect.stringContaining("timed out after 15ms"),
			diagnostics: [
				expect.objectContaining({ kind: "pipe-cleanup", message: expect.stringContaining("termination failed") }),
				expect.objectContaining({ kind: "fault", message: expect.stringContaining("timed out after 15ms") }),
			],
		});
	} finally {
		if (root && root.exitCode === null && root.signalCode === null) {
			// On Windows the working directory stays busy until the fixture actually exits.
			const closed = once(root, "close");
			root.kill();
			await closed;
		}
	}
});

test("Aborting a turn stops its active observational hook and skips the remaining declarations", async () => {
	const controller = new AbortController();
	const hooks = [
		declaration(
			"TurnStarted",
			command("require('node:fs').writeFileSync('started', 'yes'); setInterval(() => {}, 1000);"),
		),
		declaration("TurnStarted", command("require('node:fs').writeFileSync('later', 'ran');")),
		declaration("SessionEnd", command("require('node:fs').writeFileSync('shutdown', 'yes');")),
	];
	const dispatch = dispatcher(...hooks);
	const running = dispatch.dispatch({ event: "TurnStarted", turn_number: 1 }, controller.signal);
	try {
		await expect.poll(() => readFile(join(cwd(), "started"), "utf8")).toBe("yes");
	} finally {
		controller.abort();
	}
	expect(await running).toEqual({ status: "cancelled", diagnostics: [] });
	await expect(access(join(cwd(), "later"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(await dispatch.dispatch({ event: "SessionEnd", reason: "quit" })).toMatchObject({ status: "completed" });
	expect(await readFile(join(cwd(), "shutdown"), "utf8")).toBe("yes");
});

test("A cancelled blocking hook reports cancellation and its cleanup failure", async () => {
	const terminationError = new Error("could not terminate process tree");
	const outcome = { kind: "aborted", terminationError } satisfies ProcessOutcome;
	const dispatch = new HookDispatcher({
		hooks: [declaration("UserPromptSubmit", "cancelled")],
		cwd: cwd(),
		backend: { ...backend, run: () => finishedProcess(outcome) },
	});
	expect(await dispatch.dispatch(prompt)).toMatchObject({
		status: "cancelled",
		diagnostics: [
			expect.objectContaining({ kind: "pipe-cleanup", message: expect.stringContaining(terminationError.message) }),
		],
	});
});
