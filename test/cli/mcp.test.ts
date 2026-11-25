import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { getAgentPaths, getProjectPaths } from "../../src/config/index.ts";
import type { ExtensionAPI } from "../../src/extensions/index.ts";
import * as modes from "../../src/modes/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { capture, fixture, piped } from "./fixture.ts";

const serverPath = fileURLToPath(new URL("../mcp/recorded-stdio.ts", import.meta.url));
const tool = "mcp__fixture__fixture";
const code = `const found = await searchTools("fixture"); return await tools[found.find(t => t.name === "${tool}").name]({})`;
const resultText = "fixture-ok";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function setup(responses: Parameters<typeof fixture>[0] = [], models?: Parameters<typeof fixture>[1]) {
	const f = await fixture(responses, models);
	vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", join(f.cwd, "home"));
	const pidPath = join(f.cwd, "server.pid");
	const server = (mode = "normal") => ({
		command: process.execPath,
		args: [serverPath, mode],
		env: { MCP_TEST_PID_PATH: pidPath, MCP_TEST_EXPLICIT: resultText },
	});
	const configure = async (overrides: Record<string, unknown> = {}, project = false) => {
		const path = project ? getProjectPaths(f.cwd).mcp : getAgentPaths(f.agentDir).mcp;
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify({ mcpServers: { fixture: { ...server(), ...overrides } } }));
	};
	return {
		...f,
		server,
		configure,
		pidPath,
		launch: (args: string[], options?: Parameters<typeof f.run>[1]) =>
			f.run([...f.baseArgs, "--offline", "--no-session", ...args], options),
	};
}

async function assertReaped(path: string) {
	const pid = Number(await readFile(path, "utf8"));
	expect(pid).toBeGreaterThan(0);
	expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

function callFixture(direct: boolean): FauxResponseFactory {
	return ({ messages }) => {
		const tools = getCurrentTools(messages).map(({ name }) => name);
		if (direct) {
			expect(tools).toContain(tool);
			return fauxAssistantMessage(fauxToolCall(tool, {}));
		}
		expect(tools).toContain("codemode");
		expect(tools).not.toContain(tool);
		return fauxAssistantMessage(fauxToolCall("codemode", { code }));
	};
}

const reportResult: FauxResponseFactory = ({ messages }) => {
	const result = messages.findLast(({ role }) => role === "toolResult");
	expect(result).toMatchObject({ isError: false });
	expect(JSON.stringify(result)).toContain(resultText);
	return fauxAssistantMessage("MCP turn completed");
};

it.each([false, true])("calls the configured stdio fixture in print with direct exposure set to %s", async (direct) => {
	const f = await setup([callFixture(direct), reportResult]);
	await f.configure(direct ? { exposure: "direct" } : {});
	const run = f.launch(["--print", "Use the fixture"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("MCP turn completed\n");
	await assertReaped(f.pidPath);
});

it.each([
	["--no-mcp"],
	["--no-extensions"],
	["-e", "builtin:mcp", "-e", "-builtin:mcp"],
	["--help"],
	["--list-models"],
])("starts no child when invoked with %j", async (...args) => {
	const f = await setup([
		({ messages }) => {
			expect(getCurrentTools(messages).map(({ name }) => name)).not.toContain("codemode");
			expect(JSON.stringify(messages)).not.toContain(tool);
			return fauxAssistantMessage("done");
		},
	]);
	await f.configure();
	const run = f.launch([...args, "check"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	await expect(readFile(f.pidPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("allows explicit built-in loading with discovery disabled, while an explicit settings exclusion wins", async () => {
	const f = await setup([callFixture(true), reportResult, fauxAssistantMessage("excluded")]);
	await f.configure({ exposure: "direct" });
	const explicit = f.launch(["--no-extensions", "-e", "builtin:mcp", "Use the fixture"]);
	expect(await explicit.done, explicit.stderr.text()).toBe(0);
	await assertReaped(f.pidPath);
	const original = await readFile(f.pidPath, "utf8");
	await writeFile(getAgentPaths(f.agentDir).settings, JSON.stringify({ extensions: ["-builtin:mcp"] }));
	const disabled = f.launch(["-e", "builtin:mcp", "Check exclusion"]);
	expect(await disabled.done, disabled.stderr.text()).toBe(0);
	expect(await readFile(f.pidPath, "utf8")).toBe(original);
});

it.each([
	{ flags: ["--tools", "codemode"], allowed: true },
	{ flags: ["--tools", "codemode,mcp__fixture__*"], allowed: true },
	{ flags: ["--tools", "codemode,mcp__other__*"], allowed: false },
	{ flags: ["--exclude-tools", "mcp__*"], allowed: false },
	{ flags: ["--no-tools"], allowed: false },
])("applies invocation selection to the live MCP registry ($flags)", async ({ flags, allowed }) => {
	let api: ExtensionAPI | undefined;
	const f = await setup([
		() => fauxAssistantMessage(allowed ? fauxToolCall("codemode", { code }) : "No tool"),
		...(allowed ? [reportResult] : []),
	]);
	await f.configure();
	const run = f.launch([...flags, "Check selection"], {
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("session_shutdown", () => {
					expect(api?.getAllTools().some(({ name }) => name === tool)).toBe(allowed);
				});
			},
		],
	});
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stderr.text()).not.toContain("AssertionError");
});

it("asks before opening a project server and uses it after the terminal grants trust", async () => {
	const f = await setup([callFixture(true), reportResult]);
	await f.configure({ exposure: "direct" }, true);
	const stdin = Object.assign(piped(), { isTTY: true });
	const output = capture();
	const stdout = Object.assign(output.stream, { isTTY: true });
	vi.spyOn(modes, "runInteractiveMode").mockImplementationOnce(async (runtime) => {
		await runtime.initialize();
		expect(runtime.projectTrusted).toBe(true);
		await runtime.prompt("Use the trusted fixture");
		expect(f.faux.state.callCount).toBe(2);
		return 0;
	});
	const run = f.launch([], { stdin, stdout });
	try {
		await vi.waitFor(() => expect(output.text()).toContain("Trust project resources"));
		await expect(readFile(f.pidPath)).rejects.toMatchObject({ code: "ENOENT" });
		stdin.write("y\r");
		expect(await run.done, run.stderr.text()).toBe(0);
		await assertReaped(f.pidPath);
	} finally {
		stdin.destroy();
	}
});

function frames(output: string): Record<string, unknown>[] {
	return output
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

it("uses an MCP tool in JSON and writes only JSON frames to stdout", async () => {
	const f = await setup([callFixture(true), reportResult]);
	await f.configure({ exposure: "direct" });
	const run = f.launch(["--mode", "json", "Use the fixture"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(frames(run.stdout.text()).map(({ type }) => type)).toContain("agent_end");
	expect(run.stdout.text()).toContain(resultText);
	await assertReaped(f.pidPath);
});

it("uses an MCP tool in RPC and writes only protocol frames to stdout", async () => {
	const f = await setup([callFixture(true), reportResult]);
	await f.configure({ exposure: "direct" });
	const stdin = piped();
	const run = f.launch(["--mode", "rpc"], { stdin });
	try {
		stdin.write(`${JSON.stringify({ type: "prompt", id: "turn", message: "Use the fixture" })}\n`);
		await vi.waitFor(
			() => {
				expect(frames(run.stdout.text())).toContainEqual(expect.objectContaining({ type: "agent_end" }));
			},
			{ timeout: 5000 },
		);
		expect(frames(run.stdout.text())).toContainEqual(
			expect.objectContaining({ type: "response", id: "turn", success: true }),
		);
		expect(run.stdout.text()).toContain(resultText);
	} finally {
		stdin.end();
		expect(await run.done, run.stderr.text()).toBe(0);
	}
	await assertReaped(f.pidPath);
});

it("reports a never-answering direct server as failed and continues within the readiness budget", async () => {
	let requestAt = 0;
	const f = await setup([
		({ messages }) => {
			requestAt = performance.now();
			expect(getCurrentTools(messages).map(({ name }) => name)).not.toContain(tool);
			return fauxAssistantMessage("Continue without MCP");
		},
	]);
	await f.configure({ ...f.server("never"), exposure: "direct" });
	const start = performance.now();
	const run = f.launch(["Continue"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(requestAt - start).toBeLessThan(11_000);
	expect(run.stderr.text()).toContain("MCP fixture (failed)");
	expect(run.stdout.text()).toBe("Continue without MCP\n");
	await assertReaped(f.pidPath);
}, 15_000);

it.each(["abort", "error"])("reaps the fixture after a provider %s", async (outcome) => {
	const started = Promise.withResolvers<void>();
	const f = await setup([
		async (context, options) => {
			started.resolve();
			if (outcome === "abort" && options?.signal && !options.signal.aborted) {
				const signal = options.signal;
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			}
			throw new Error("fixture provider stopped");
		},
	]);
	await f.configure({ exposure: "direct" });
	const run = f.launch(["Use the fixture"]);
	if (outcome === "abort") {
		await started.promise;
		run.signals.emit("SIGINT");
	}
	expect(await run.done).toBe(outcome === "abort" ? 130 : 1);
	await assertReaped(f.pidPath);
});

it("round-trips mcp add, list and remove in a temp agent directory without loading extensions", async () => {
	const f = await setup();
	const server = f.server();
	const factory = vi.fn();
	const options = { extensionFactories: [factory] };
	const added = f.run(
		["mcp", "add", "fixture", "--env", `MCP_TEST_PID_PATH=${f.pidPath}`, "--", server.command, ...server.args],
		options,
	);
	expect(await added.done, added.stderr.text()).toBe(0);
	await expect(readFile(f.pidPath)).rejects.toMatchObject({ code: "ENOENT" });
	const listed = f.run(["mcp", "list", "--json"], options);
	expect(await listed.done, listed.stderr.text()).toBe(0);
	expect(JSON.parse(listed.stdout.text())).toMatchObject({
		servers: [{ name: "fixture", state: "connected", tools: ["fixture"] }],
	});
	await assertReaped(f.pidPath);
	const removed = f.run(["mcp", "remove", "fixture"], options);
	expect(await removed.done, removed.stderr.text()).toBe(0);
	expect(JSON.parse(await readFile(getAgentPaths(f.agentDir).mcp, "utf8"))).toMatchObject({ mcpServers: {} });
	expect(factory).not.toHaveBeenCalled();
});

it("prepares direct tools before automatic compaction dispatches the generation's first request", async () => {
	let api: ExtensionAPI | undefined;
	const f = await setup(
		[
			({ messages }) => {
				expect(JSON.stringify(messages)).toContain("old evidence");
				expect(api?.getActiveTools()).toContain(tool);
				return fauxAssistantMessage("Compacted evidence");
			},
			callFixture(true),
			reportResult,
		],
		[{ id: "small", contextWindow: 4800, maxTokens: 512 }],
	);
	await f.configure({ exposure: "direct" });
	await writeFile(
		getAgentPaths(f.agentDir).settings,
		JSON.stringify({
			compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 15 },
			contextFolding: false,
		}),
	);
	const session = SessionManager.create(f.cwd, f.cwd);
	await session.appendMessage({
		role: "user",
		content: "old evidence ".repeat(1200),
		timestamp: Date.now(),
	});
	await session.appendMessage(fauxAssistantMessage("Previous answer"));
	await session.appendMessage({ role: "user", content: "Recent question", timestamp: Date.now() });
	await session.appendMessage(fauxAssistantMessage("Recent answer"));
	const path = session.getSessionFile();
	await session.close();
	if (!path) throw new Error("Expected a persisted session");
	const run = f.run([...f.baseArgs, "--offline", "--session", path, "--mode", "json", "Use the fixture"], {
		extensionFactories: [
			(pi) => {
				api = pi;
			},
		],
	});
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(frames(run.stdout.text())).toContainEqual(
		expect.objectContaining({ type: "compaction_start", reason: "threshold" }),
	);
	expect(run.stdout.text()).toContain("MCP turn completed");
	expect(f.faux.state.callCount).toBe(3);
	await assertReaped(f.pidPath);
});

it("strips configured provider credential variables from the stdio child", async () => {
	const f = await setup([
		callFixture(true),
		({ messages }) => {
			const result = messages.findLast(({ role }) => role === "toolResult");
			expect(result).toMatchObject({ isError: false });
			expect(JSON.stringify(result)).toContain("providerSecret");
			expect(JSON.stringify(result)).not.toContain("fake-secret");
			return fauxAssistantMessage("Credential names filtered");
		},
	]);
	vi.stubEnv("OPENAI_API_KEY", "fake-secret");
	vi.stubEnv("MCP_TEST_EXPLICIT", "fake-secret");
	await f.configure({
		exposure: "direct",
		env: { MCP_TEST_PID_PATH: f.pidPath },
	});
	await writeFile(
		join(f.agentDir, "models.json"),
		JSON.stringify({
			providers: { custom: { apiKey: `\${MCP_TEST_EXPLICIT}` } },
		}),
	);
	const run = f.launch(["Use the fixture"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("Credential names filtered\n");
});

it("loads a deferred MCP tool through the built-in tool search", async () => {
	const f = await setup([
		({ messages }) => {
			const tools = getCurrentTools(messages).map(({ name }) => name);
			expect(tools).toContain("tool_search");
			expect(tools).not.toContain(tool);
			return fauxAssistantMessage(fauxToolCall("tool_search", { query: tool }));
		},
		callFixture(true),
		reportResult,
	]);
	await f.configure({ exposure: "deferred" });
	const run = f.launch(["Use the deferred fixture"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("MCP turn completed\n");
	await assertReaped(f.pidPath);
});

it("prepares direct tools before a branch summary is the generation's first request", async () => {
	let api: ExtensionAPI | undefined;
	const f = await setup([
		({ messages }) => {
			expect(JSON.stringify(messages)).toContain("Evidence from the previous branch");
			expect(api?.getActiveTools()).toContain(tool);
			return fauxAssistantMessage("Branch evidence summarized");
		},
		callFixture(true),
		reportResult,
	]);
	await f.configure({ exposure: "direct" });
	const session = SessionManager.create(f.cwd, f.cwd);
	await session.appendMessage({ role: "user", content: "Question", timestamp: Date.now() });
	const target = await session.appendMessage(fauxAssistantMessage("Answer"));
	await session.appendMessage({
		role: "user",
		content: "Evidence from the previous branch",
		timestamp: Date.now(),
	});
	await session.appendMessage(fauxAssistantMessage("Acknowledged"));
	const path = session.getSessionFile();
	await session.close();
	if (!path) throw new Error("Expected a persisted session");
	vi.spyOn(modes, "runInteractiveMode").mockImplementationOnce(async (runtime) => {
		await runtime.initialize();
		const result = await runtime.navigateTree(target, { summarize: true });
		expect(result.summaryEntry?.summary).toContain("Branch evidence summarized");
		await runtime.prompt("Use the fixture after navigation");
		return 0;
	});
	const input = Object.assign(piped(), { isTTY: true });
	const stdout = Object.assign(capture().stream, { isTTY: true });
	const run = f.run([...f.baseArgs, "--offline", "--session", path], {
		stdin: input,
		stdout,
		extensionFactories: [
			(pi) => {
				api = pi;
			},
		],
	});
	try {
		expect(await run.done, run.stderr.text()).toBe(0);
		expect(f.faux.state.callCount).toBe(3);
		await assertReaped(f.pidPath);
	} finally {
		input.destroy();
	}
});
