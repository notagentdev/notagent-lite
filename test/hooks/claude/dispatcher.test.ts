import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { ClaudeDispatcherOptions } from "../../../src/hooks/claude/dispatcher.ts";
import {
	type BackgroundResult,
	type ClaudeHook,
	ClaudeHookDispatcher,
	type ClaudeHookEvent,
	parseClaudeHooks,
} from "../../../src/hooks/index.ts";
import { backend, command, emit, workspace } from "../helpers.ts";

const cwd = workspace();

function hook(event: ClaudeHookEvent, handler: object, matcher?: string, origin = {}): ClaudeHook {
	const parsed = parseClaudeHooks(
		{ [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [handler] }] },
		{ kind: "settings", source: "test", anchor: cwd(), ...origin },
	);
	expect(parsed.diagnostics).toEqual([]);
	const [first] = parsed.hooks;
	if (!first) throw new Error("No hook");
	return first;
}

const placeholder = (name: string) => ["$", "{", name, "}"].join("");
const run = (text: string, extra: object = {}) => ({ type: "command", command: text, ...extra });

function setup(hooks: readonly ClaudeHook[], options: Partial<ClaudeDispatcherOptions> = {}) {
	const failures: string[] = [];
	const messages: string[] = [];
	const sequences: string[] = [];
	const statuses: (string | undefined)[] = [];
	const background: BackgroundResult[] = [];
	const dispatcher = new ClaudeHookDispatcher({
		hooks,
		cwd: cwd(),
		projectDir: cwd(),
		config: {},
		shells: async () => ({ bash: backend, gitBash: true, powershell: async () => backend }),
		envFile: async () => join(cwd(), "env"),
		effort: () => "high",
		callMcpTool: async () => undefined,
		judge: async () => ({ ok: true }),
		outputDir: async () => join(cwd(), "out"),
		onBackground: (result) => background.push(result),
		onFailure: ({ message }) => failures.push(message ?? ""),
		onSystemMessage: (message) => messages.push(message),
		onTerminalSequence: (sequence) => sequences.push(sequence),
		onStatus: (message) => statuses.push(message),
		...options,
	});
	onTestFinished(() => dispatcher.close());
	const dispatch = (event: ClaudeHookEvent, input: object = {}, extra: object = {}) =>
		dispatcher.dispatch({ event, input: { hook_event_name: event, ...input }, ...extra }, new AbortController().signal);
	return { dispatcher, dispatch, failures, messages, sequences, statuses, background };
}

const specific = (event: string, fields: object) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...fields } });

test("Runs matching hooks at the same time and gives them the input and the environment", async () => {
	const wait = (own: string, other: string) =>
		command(`
			const fs = require("node:fs");
			fs.writeFileSync(${JSON.stringify(own)}, fs.readFileSync(0));
			const timer = setInterval(() => {
				if (fs.existsSync(${JSON.stringify(other)})) { clearInterval(timer); process.stdout.write(process.env.CLAUDE_PROJECT_DIR + process.env.CLAUDE_EFFORT); }
			}, 10);
		`);
	const { dispatch } = setup([
		hook("SessionStart", run(wait("a", "b"))),
		hook("SessionStart", run(wait("b", "a"))),
		hook("SessionStart", run(emit("no")), "resume"),
	]);
	const result = await dispatch("SessionStart", { source: "startup" }, { subjects: ["startup"] });
	expect(result.context).toEqual([`${cwd()}high`, `${cwd()}high`]);
	expect(JSON.parse(await readFile(join(cwd(), "a"), "utf8"))).toEqual({
		hook_event_name: "SessionStart",
		source: "startup",
	});
});

test("Exit code 2 blocks, other codes do not, and valid JSON counts despite the code", async () => {
	const { dispatch, failures } = setup([
		hook("PreToolUse", run(emit("", 2, "stop"))),
		hook("PreToolUse", run(emit("", 1, "broken"))),
		hook("PreToolUse", run(emit(specific("PreToolUse", { permissionDecision: "ask" }), 1))),
	]);
	const result = await dispatch("PreToolUse", {}, { subjects: ["Bash"] });
	expect(result.blocks).toMatchObject([
		{ reason: "stop", label: expect.stringMatching(/^PreToolUse:Bash hook error: \[/) },
	]);
	expect(result.permission).toMatchObject({ decision: "ask" });
	expect(failures).toEqual(["broken"]);
});

test("Takes the strictest permission decision", async () => {
	const decide = (permissionDecision: string) =>
		hook("PreToolUse", run(emit(specific("PreToolUse", { permissionDecision }))));
	const result = await setup([decide("allow"), decide("deny"), decide("ask")]).dispatch("PreToolUse");
	expect(result.permission?.decision).toBe("deny");
});

test("onFailure block turns failures and timeouts into blocks", async () => {
	const strict = { onFailure: "block" };
	const { dispatch } = setup([
		hook("PreToolUse", run(emit("", 1, "broken"), strict)),
		hook("PreToolUse", run(command("setTimeout(() => {}, 60_000)"), { ...strict, timeout: 0.2 })),
	]);
	const { blocks } = await dispatch("PreToolUse");
	expect(blocks.map(({ reason }) => reason)).toEqual([
		'failed; blocking because onFailure is "block"\nbroken',
		'timed out; blocking because onFailure is "block"\ntimed out after 0.2s',
	]);
});

test("Accepts fractional milliseconds for handler and SessionEnd deadlines", async () => {
	const { dispatch } = setup(
		[
			hook("PreToolUse", { type: "prompt", prompt: "check", timeout: 1.2345 }),
			hook("SessionEnd", run(emit(""), { timeout: 2.3456 })),
		],
		{ env: {} },
	);
	for (const event of ["PreToolUse", "SessionEnd"] as const)
		expect((await dispatch(event)).runs).toMatchObject([{ status: "success" }]);
});

test("A missing script does not keep the model at work", async () => {
	const { dispatch, failures } = setup([hook("Stop", run(emit("", 2, "sh: can't open x")))]);
	expect((await dispatch("Stop")).blocks).toEqual([]);
	expect(failures).toEqual(["sh: can't open x"]);
});

test("Runs the same settings handler once and starts args without a shell", async () => {
	const file = join(cwd(), "$x y");
	const handler = {
		type: "command",
		command: process.execPath,
		args: [
			"-e",
			"require('node:fs').appendFileSync(process.argv[1], 'x')",
			`${placeholder("CLAUDE_PROJECT_DIR")}/$x y`,
		],
	};
	await setup([hook("Stop", handler), hook("Stop", handler)]).dispatch("Stop");
	expect(await readFile(file, "utf8")).toBe("x");
});

test("Runs a hook with if only for matching calls of tool events", async () => {
	const { dispatch } = setup([
		hook("PreToolUse", run(emit("", 2, "git"), { if: "Bash(git *)" })),
		hook("Stop", run(emit("", 2, "never"), { if: "Bash" })),
	]);
	const call = (text: string) => ({ subjects: ["Bash"], call: { tool: "bash", input: { command: text } } });
	expect((await dispatch("PreToolUse", {}, call("git push"))).blocks).toHaveLength(1);
	expect((await dispatch("PreToolUse", {}, call("ls"))).blocks).toEqual([]);
	expect((await dispatch("Stop")).blocks).toEqual([]);
});

test("Reports messages, sequences and status, and moves long text to a file", async () => {
	const long = "x".repeat(10_001);
	const { dispatch, messages, sequences, statuses } = setup([
		hook("UserPromptSubmit", run(emit(JSON.stringify({ systemMessage: "hi", terminalSequence: "\u0007" })))),
		hook("UserPromptSubmit", run(emit(long), { statusMessage: "Checking" })),
	]);
	const { context } = await dispatch("UserPromptSubmit");
	expect(messages).toEqual(["hi"]);
	expect(sequences).toEqual(["\u0007"]);
	expect(statuses).toEqual(["Checking", undefined]);
	expect(context[0]).toContain(join(cwd(), "out", "hook-output-1.txt"));
	expect(await readFile(join(cwd(), "out", "hook-output-1.txt"), "utf8")).toBe(long);
});

test("A replacement dispatcher sharing the output directory preserves earlier files", async () => {
	const save = async (text: string) => {
		const { dispatch } = setup([hook("UserPromptSubmit", run(emit(text)))]);
		return (await dispatch("UserPromptSubmit")).context[0];
	};
	const first = "a".repeat(10_001);
	const second = "b".repeat(10_001);
	const file = (n: number) => join(cwd(), "out", `hook-output-${n}.txt`);
	expect(await save(first)).toContain(file(1));
	expect(await save(second)).toContain(file(2));
	expect(await readFile(file(1), "utf8")).toBe(first);
	expect(await readFile(file(2), "utf8")).toBe(second);
});

test("Background hooks report later, and asyncRewake wakes the model", async () => {
	const { dispatch, background } = setup([
		hook("PostToolUse", run(emit(`log\n${specific("PostToolUse", { additionalContext: "later" })}`), { async: true })),
		hook("PostToolUse", run(emit("", 2, "wake up"), { asyncRewake: true })),
	]);
	expect((await dispatch("PostToolUse")).context).toEqual([]);
	await expect.poll(() => background.length, { timeout: 5_000 }).toBe(2);
	expect(background).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ context: ["later"] }),
			expect.objectContaining({ wake: "wake up" }),
		]),
	);
});

test("asyncRewake adds its message and summary, and waits when the process ends after the turn", async () => {
	const rewake = { asyncRewake: true, rewakeMessage: "Review:", rewakeSummary: "found issues" };
	const own = hook("PostToolUse", run(emit("", 2, "a bug"), rewake));
	const override = hook("PostToolUse", run(emit('{"rewakeSummary":"found one"}', 2, "a bug"), rewake));
	const later = setup([own, override]);
	await later.dispatch("PostToolUse");
	await expect.poll(() => later.background.length, { timeout: 5_000 }).toBe(2);
	expect(later.background.map(({ wake }) => wake)).toEqual(["Review:\na bug", "Review:\na bug"]);
	expect(later.background.flatMap(({ notices }) => notices).sort()).toEqual(["found issues", "found one"]);
	const single = setup([own], { singleRun: true });
	expect((await single.dispatch("PostToolUse")).blocks).toMatchObject([{ reason: "a bug" }]);
	expect(single.background).toEqual([]);
});

test("Posts to HTTP hooks with permitted variables only", async () => {
	const requests: { headers: NodeJS.Dict<string | string[]>; body: string }[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push({ headers: request.headers, body });
		response.statusCode = request.url === "/bad" ? 500 : 200;
		response.end(request.url === "/text" ? "text" : JSON.stringify({ decision: "block", reason: "no" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => void server.close());
	const address = server.address();
	const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
	const http = (path: string, extra = {}) => hook("PostToolUse", { type: "http", url: base + path, ...extra });
	const { dispatch, failures } = setup(
		[
			http("/ok", { headers: { "x-key": `$KEY-${placeholder("OTHER")}` }, allowedEnvVars: ["KEY"] }),
			http("/bad"),
			http("/text"),
			hook("PostToolUse", { type: "http", url: "http://blocked.invalid/" }),
		],
		{ env: { KEY: "k", OTHER: "o" }, config: { allowedHttpHookUrls: ["http://127.0.0.1:*"] } },
	);
	const { blocks } = await dispatch("PostToolUse", { tool_name: "Bash" });
	expect(blocks).toMatchObject([{ reason: "no" }]);
	expect(requests.find(({ headers }) => headers["x-key"])).toMatchObject({
		headers: { "x-key": "k-", "content-type": "application/json" },
		body: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash" }),
	});
	expect(failures).toEqual([
		expect.stringContaining("HTTP 500"),
		expect.stringContaining("did not answer with a JSON object"),
		expect.stringContaining("not in allowedHttpHookUrls"),
	]);
});

test("Calls MCP tools with substituted input", async () => {
	const calls: unknown[] = [];
	const { dispatch, failures } = setup(
		[
			hook("PostToolUse", {
				type: "mcp_tool",
				server: "s",
				tool: "t",
				input: { file: placeholder("tool_input.file_path") },
			}),
			hook("PostToolUse", { type: "mcp_tool", server: "gone", tool: "t" }),
		],
		{
			callMcpTool: async ({ server }, input) => {
				if (server === "gone") return undefined;
				calls.push(input);
				return { isError: false, content: [{ type: "text", text: '{"decision":"block","reason":"scan"}' }] };
			},
		},
	);
	const { blocks } = await dispatch("PostToolUse", { tool_input: { file_path: "/a" } });
	expect(calls).toEqual([{ file: "/a" }]);
	expect(blocks).toMatchObject([{ reason: "scan" }]);
	expect(failures).toEqual(['MCP tool "t" on server "gone" is not available']);
});

test("Prompt and agent hooks judge the input", async () => {
	const prompts: string[] = [];
	const answer = { ok: false, reason: "not done" };
	const options: Partial<ClaudeDispatcherOptions> = {
		judge: async ({ prompt }) => {
			prompts.push(prompt);
			return answer;
		},
	};
	const judged = setup(
		[
			hook("PreToolUse", { type: "prompt", prompt: "Check $ARGUMENTS for \\$5" }),
			hook("PreToolUse", { type: "agent", prompt: "Look" }),
		],
		options,
	);
	const { blocks } = await judged.dispatch("PreToolUse");
	expect(blocks).toMatchObject([
		{ reason: "not done", endsTurn: true },
		{ reason: "not done", endsTurn: false },
	]);
	const input = '{"hook_event_name":"PreToolUse"}';
	expect(prompts).toEqual([`Check ${input} for $5`, `Look\n\n${input}`]);
});

test("Skill hooks run after their activation, and once only once", async () => {
	const { dispatcher, dispatch } = setup([]);
	const skill = { kind: "skill", name: "s" };
	const hooks = [hook("Stop", run(emit("", 0), { once: true }), undefined, skill)];
	dispatcher.activateSkill("s", hooks);
	dispatcher.activateSkill("s", hooks);
	expect((await dispatch("Stop")).runs).toHaveLength(1);
	expect((await dispatch("Stop")).runs).toHaveLength(0);
});

test("Concurrent events claim a once hook once and a failed attempt can be retried", async () => {
	let attempts = 0;
	const { dispatcher, dispatch } = setup([], {
		judge: async () => {
			if (++attempts === 1) throw new Error("temporarily unavailable");
			return { ok: true };
		},
	});
	dispatcher.activateSkill("demo", [
		hook("PreToolUse", { type: "prompt", prompt: "check", once: true }, undefined, { kind: "skill" }),
	]);
	const concurrent = async () =>
		(await Promise.all([dispatch("PreToolUse"), dispatch("PreToolUse")])).flatMap((result) => result.runs);
	expect(await concurrent()).toMatchObject([{ status: "error" }]);
	expect(await concurrent()).toMatchObject([{ status: "success" }]);
	expect((await dispatch("PreToolUse")).runs).toHaveLength(0);
	expect(attempts).toBe(2);
});

test("Lists the files that FileChanged matchers name", async () => {
	await mkdir(join(cwd(), "x"));
	await writeFile(join(cwd(), ".env"), "");
	const { dispatcher } = setup([hook("FileChanged", run("x"), ".env|.envrc")]);
	expect(dispatcher.watchedFiles()).toEqual([join(cwd(), ".env"), join(cwd(), ".envrc")]);
});
