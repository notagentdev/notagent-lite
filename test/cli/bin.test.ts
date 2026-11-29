import { execFile, spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text as readText } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { TrustStore } from "../../src/config/index.ts";
import { posixOnly } from "../platform.ts";
import { fixture } from "./fixture.ts";

const exec = promisify(execFile);

async function longReplyFixture(text: string) {
	const { cwd, agentDir } = await fixture();
	const path = join(cwd, "long-reply.ts");
	await writeFile(
		path,
		`import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
		export default function(pi) {
			const faux = fauxProvider({
				provider: "pipe-test", models: [{ id: "test" }], tokenSize: { min: 1024, max: 1024 }
			});
			faux.setResponses([() => {
				console.error("reply ready");
				return fauxAssistantMessage(${JSON.stringify(text)});
			}]);
			pi.registerProvider(faux.provider);
		}`,
	);
	const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const args = [
		cli,
		"--offline",
		"--no-session",
		"--no-extensions",
		"-e",
		path,
		"--provider",
		"pipe-test",
		"--model",
		"test",
	];
	const options = { cwd, env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir } };
	return { args, options };
}

async function readSlowly(stream: Readable): Promise<string> {
	const chunks: Buffer[] = [];
	const readable = on(stream, "readable", { close: ["end", "close"] });
	while (!(await readable.next()).done) {
		while (true) {
			const chunk: Buffer | null = stream.read(4096);
			if (chunk === null) break;
			chunks.push(chunk);
			await delay(20);
		}
	}
	return Buffer.concat(chunks).toString("utf8");
}

const mebibyteReply = "0123456789abcdef".repeat(65_536);

posixOnly("requires a POSIX FIFO").test(
	"delivers the full print reply to a FIFO reader that starts late",
	async () => {
		const { args, options } = await longReplyFixture(mebibyteReply);
		const path = join(options.cwd, "output.fifo");
		await exec("mkfifo", [path]);
		const [reader, writer] = await Promise.all([open(path, "r"), open(path, "w")]);
		const child = spawn(process.execPath, [...args, "--print", "go"], {
			...options,
			stdio: ["ignore", writer.fd, "pipe"],
		});
		const closed = once(child, "close");
		const diagnostics = child.stderr && createInterface({ input: child.stderr });
		try {
			await writer.close();
			if (!diagnostics) throw new Error("The test requires redirected stderr");
			expect(await once(diagnostics, "line")).toEqual(["reply ready"]);
			await delay(1_000);
			expect(await readText(reader.createReadStream({ autoClose: false }))).toBe(`${mebibyteReply}\n`);
			expect(await closed).toEqual([0, null]);
		} finally {
			child.kill();
			await reader.close();
		}
	},
	10_000,
);

it("delivers the full print reply when the reader starts after the former drain deadline", async () => {
	const { args, options } = await longReplyFixture(mebibyteReply);
	const child = spawn(process.execPath, [...args, "--print", "go"], options);
	const closed = once(child, "close");
	const diagnostics = createInterface({ input: child.stderr });
	child.stdin.end();
	try {
		expect(await once(diagnostics, "line")).toEqual(["reply ready"]);
		await delay(2_500);
		expect(await readText(child.stdout)).toBe(`${mebibyteReply}\n`);
		expect(await closed).toEqual([0, null]);
	} finally {
		child.stdout.destroy();
		child.kill();
	}
}, 10_000);

it.each(["json", "rpc"])(
	"delivers every %s prompt event to a slow reader",
	async (mode) => {
		const reply = "0123456789abcdef".repeat(4_096);
		const { args, options } = await longReplyFixture(reply);
		const child = spawn(process.execPath, [...args, "--mode", mode, ...(mode === "json" ? ["go"] : [])], options);
		const closed = once(child, "close");
		const diagnostics = readText(child.stderr);
		child.stdin.end(mode === "rpc" ? '{"type":"prompt","id":"run","message":"go"}\n' : undefined);
		try {
			const raw = await readSlowly(child.stdout);
			expect(await closed, await diagnostics).toEqual([0, null]);
			expect(raw.endsWith("\n")).toBe(true);
			const records = raw
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			const expected = mode === "rpc" ? "response" : "session";
			expect(records.map((record) => record.assistantMessageEvent?.type ?? record.type).sort()).toEqual(
				[
					expected,
					"agent_start",
					"turn_start",
					"message_start",
					"message_end",
					"message_start",
					"message_end",
					"message_start",
					"message_end",
					"text_start",
					...Array.from({ length: 16 }, () => "text_delta"),
					"text_end",
					"turn_end",
					"agent_end",
					"agent_settled",
				].sort(),
			);
			if (mode === "rpc") {
				expect(records.find((record) => record.type === "response")).toMatchObject({
					id: "run",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			}
			const deltas = records.filter((record) => record.assistantMessageEvent?.type === "text_delta");
			expect(deltas.map((record) => record.assistantMessageEvent.delta).join("")).toBe(reply);
			expect(
				records.find((record) => record.type === "message_end" && record.message.role === "assistant"),
			).toMatchObject({
				message: { content: [{ type: "text", text: reply }] },
			});
			expect(records.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });
		} finally {
			child.stdout.destroy();
			child.kill();
		}
	},
	10_000,
);

it("returns exit 1 promptly when a reader closes partway through print output", async () => {
	const { args, options } = await longReplyFixture(mebibyteReply);
	const child = spawn(process.execPath, [...args, "--print", "go"], options);
	const closed = once(child, "close");
	const diagnostics = readText(child.stderr);
	child.stdin.end();
	try {
		await once(child.stdout, "readable");
		const start = performance.now();
		child.stdout.destroy();
		expect(await closed).toEqual([1, null]);
		expect(performance.now() - start).toBeLessThan(2_000);
		expect(await diagnostics).toMatch(/Could not write stdout:.*(?:EPIPE|ECONNRESET)/);
	} finally {
		child.stdout.destroy();
		child.kill();
	}
});

posixOnly("requires delivery of POSIX signals while the binary is backpressured").test.each([
	["SIGINT", 130],
	["SIGTERM", 143],
] as const)("returns the %s exit status when the stdout reader is stalled", async (signal, code) => {
	const { args, options } = await longReplyFixture(mebibyteReply);
	const child = spawn(process.execPath, [...args, "--print", "go"], options);
	const exited = once(child, "exit");
	child.stderr.resume();
	child.stdin.end();
	try {
		await once(child.stdout, "readable");
		const start = performance.now();
		child.kill(signal);
		expect(await exited).toEqual([code, null]);
		expect(performance.now() - start).toBeLessThan(3_000);
	} finally {
		child.stdout.destroy();
		child.kill();
	}
});

it("writes the full print reply to a regular file", async () => {
	const { args, options } = await longReplyFixture(mebibyteReply);
	const path = join(options.cwd, "stdout.txt");
	const destination = await open(path, "w");
	try {
		const child = spawn(process.execPath, [...args, "--print", "go"], {
			...options,
			stdio: ["ignore", destination.fd, "pipe"],
		});
		const closed = once(child, "close");
		child.stderr?.resume();
		expect(await closed).toEqual([0, null]);
		expect(await readFile(path, "utf8")).toBe(`${mebibyteReply}\n`);
	} finally {
		await destination.close();
	}
});

it("prints the version without settings and discovers extension flags for help", async () => {
	const { cwd, agentDir } = await fixture();
	const path = join(cwd, "help-extension.ts");
	await writeFile(
		path,
		`export default (pi) => pi.registerFlag("profile", { type: "string", description: "Choose a profile" });`,
	);
	const env = { ...process.env, NOTAGENT_LITE_AGENT_DIR: join(process.cwd(), "package.json") };
	const [version, help, manifestText] = await Promise.all([
		exec(process.execPath, ["src/cli.ts", "--version"], { env }),
		exec(process.execPath, ["src/cli.ts", "--help", "--offline", "--no-extensions", "-e", path], {
			env: { ...env, NOTAGENT_LITE_AGENT_DIR: agentDir },
		}),
		readFile(new URL("../../package.json", import.meta.url), "utf8"),
	]);
	const manifest: { version: string } = JSON.parse(manifestText);
	expect(version).toEqual({ stdout: `${manifest.version}\n`, stderr: "" });
	expect(help.stderr).toBe("");
	expect(help.stdout).toContain("Usage: notagent-lite");
	expect(help.stdout).toContain("--list-models");
	expect(help.stdout).toMatch(/--profile <value> +Choose a profile/);
	expect(help.stdout).not.toContain("--export");
});

it("lists only the matching available models without opening a session or probing the shell", async () => {
	const { run } = await fixture(
		[],
		[
			{ id: "plain", contextWindow: 8192, maxTokens: 4096 },
			{ id: "vision", reasoning: true, input: ["text", "image"], contextWindow: 64_000, maxTokens: 8_000 },
		],
	);
	const result = run(["--list-models", "vision", "--offline", "--resume"]);
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toMatch(
		/^provider +model +context +max-out +thinking +images\ncli-test +vision +64K +8K +yes +yes\n$/,
	);
	expect(result.stderr.text()).toBe("");
});

it("loads extension flags and sends extension console and stream writes to stderr", async () => {
	const { cwd, baseArgs, run } = await fixture([fauxAssistantMessage("final")]);
	await writeFile(
		join(cwd, "extension.ts"),
		`export default function(pi) {
		console.log("factory log");
		pi.registerFlag("custom", { type: "string" });
		pi.registerFlag("switch", { type: "boolean" });
		pi.on("session_start", (...[, ctx]) => {
			process.stdout.write("direct stdout\\n");
			console.log("value", pi.getFlag("custom"), pi.getFlag("switch"), ctx.hasUI, ctx.mode);
		});
	}`,
	);
	const result = run([
		...baseArgs,
		"--no-session",
		"--no-extensions",
		"-e",
		"extension.ts",
		"--custom=hello",
		"--switch",
		"prompt",
	]);
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toBe("final\n");
	expect(result.stderr.text()).toContain("factory log\n");
	expect(result.stderr.text()).toContain("direct stdout\n");
	expect(result.stderr.text()).toContain("value hello true false print\n");
	const unknown = run([...baseArgs, "--no-session", "--no-extensions", "--unregistered=test"]);
	expect(await unknown.done).toBe(1);
	expect(unknown.stderr.text()).toContain("Unknown option: --unregistered.");
});

it("resolves a provider registered by an extension before picking the CLI model", async () => {
	const { faux, baseArgs, run } = await fixture([fauxAssistantMessage("from native provider")]);
	const result = run([...baseArgs, "--no-session", "go"], {
		modelOptions: { providerFactories: {} },
		extensionFactories: [
			(pi) => {
				pi.registerProvider(faux.provider);
			},
		],
	});
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toBe("from native provider\n");
});

it("isolates native fd writes and child stdout from binary JSON output", async () => {
	const { cwd, agentDir } = await fixture();
	const file = join(cwd, "descriptor.ts");
	const piAi = import.meta.resolve("@earendil-works/pi-ai");
	await writeFile(
		file,
		`import { writeSync } from "node:fs";
		import { execFileSync } from "node:child_process";
		import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAi)};
		export default function(pi) {
			writeSync(1, "native stdout\\n");
			execFileSync(process.execPath, ["-e", "process.stdout.write('child stdout\\\\n')"], { stdio: "inherit" });
			const faux = fauxProvider({ provider: "descriptor-test", models: [{ id: "test" }] });
			faux.setResponses([fauxAssistantMessage("isolated reply")]);
			pi.registerProvider(faux.provider);
		}
	`,
	);
	const child = exec(
		process.execPath,
		[
			"src/cli.ts",
			"--mode=json",
			"--no-session",
			"--no-extensions",
			"-e",
			file,
			"--provider",
			"descriptor-test",
			"--model",
			"test",
			"go",
		],
		{ env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir }, timeout: 10_000 },
	);
	child.child.stdin?.end();
	const { stdout, stderr } = await child;
	const lines = stdout
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(lines[0]).toMatchObject({ type: "session" });
	expect(lines).toContainEqual(
		expect.objectContaining({
			type: "message_end",
			message: expect.objectContaining({ role: "assistant" }),
		}),
	);
	expect(stderr).toBe("native stdout\nchild stdout\n");
}, 15_000);

const fauxExtension = fileURLToPath(new URL("../modes/rpc/faux-extension.ts", import.meta.url));

it("accepts an RPC extension string whose separate value starts with @", async () => {
	const { cwd, agentDir } = await fixture();
	const extension = join(cwd, "flag.ts");
	await writeFile(
		extension,
		`export default (pi) => {
		pi.registerFlag("token", { type: "string" });
		pi.registerFlag("enabled", { type: "boolean" });
		if (pi.getFlag("enabled") !== true || pi.getFlag("token") !== "@value") throw new Error("factory flag mismatch");
		pi.on("session_start", () => console.error(JSON.stringify([pi.getFlag("token"), pi.getFlag("enabled")])));
	};`,
	);
	const child = spawn(
		process.execPath,
		[
			"src/cli.ts",
			"--mode",
			"rpc",
			"--offline",
			"--no-session",
			"-e",
			extension,
			"-e",
			fauxExtension,
			"--provider",
			"rpc-e2e",
			"--model",
			"test-model",
			"--token",
			"@value",
			"--enabled",
			"ignored-prompt",
		],
		{ env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir } },
	);
	const closed = once(child, "close");
	let diagnostics = "";
	child.stderr.on("data", (chunk: Buffer) => {
		diagnostics += chunk.toString();
	});
	child.stdout.resume();
	child.stdin.end();
	expect(await closed).toEqual([0, null]);
	expect(diagnostics).toContain('["@value",true]');
});

posixOnly("requires delivery of SIGTERM to the binary as a POSIX signal").test(
	"returns from binary SIGTERM when an RPC startup hook holds a live handle",
	async () => {
		const { cwd, agentDir } = await fixture();
		const extension = join(cwd, "stalled.ts");
		await writeFile(
			extension,
			`export default (pi) => {
		pi.on("session_start", async () => {
			console.error("stalled hook ready");
			await new Promise((resolve) => setTimeout(resolve, 8000));
		});
	};`,
		);
		const child = spawn(
			process.execPath,
			[
				"src/cli.ts",
				"--mode",
				"rpc",
				"--offline",
				"--no-session",
				"-e",
				extension,
				"-e",
				fauxExtension,
				"--provider",
				"rpc-e2e",
				"--model",
				"test-model",
			],
			{ env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir } },
		);
		const closed = once(child, "close");
		let diagnostics = "";
		child.stderr.on("data", (chunk: Buffer) => {
			diagnostics += chunk.toString();
		});
		child.stdout.resume();
		try {
			await vi.waitFor(() => expect(diagnostics).toContain("stalled hook ready"), { timeout: 4_000 });
			const start = performance.now();
			child.kill("SIGTERM");
			expect(await closed).toEqual([143, null]);
			expect(performance.now() - start).toBeLessThan(3_500);
		} finally {
			child.stdin.end();
			if (child.exitCode === null) child.kill("SIGTERM");
		}
	},
	13_000,
);

// The three sequential CLI launches took about 16 seconds on the Windows test PC.
it("opens a named session by exact ID and applies leading tool removal before startup", async () => {
	const { cwd, agentDir } = await fixture();
	const dir = join(cwd, "sessions");
	const args = [
		"src/cli.ts",
		"--mode=json",
		"--offline",
		"-e",
		fauxExtension,
		"--provider",
		"rpc-e2e",
		"--model",
		"test-model",
		"--session-dir",
		dir,
		"--session-id",
		"team.1",
		"-n",
		"Project review",
		"-t",
		"-write",
		"-xt",
		"ed*",
	];
	const options = { env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir } };
	const run = (extra: string[]) => {
		const result = exec(process.execPath, [...args, ...extra], options);
		result.child.stdin?.end();
		return result;
	};
	const first = await run(["first"]);
	const second = await run(["second"]);
	const [header] = first.stdout.split("\n");
	expect(JSON.parse(header ?? "")).toMatchObject({ id: "team.1" });
	expect(second.stdout.split("\n")[0]).toBe(header);
	expect(first.stdout).toContain("answer from the faux provider");
	const { SessionManager } = await import("../../src/session/index.ts");
	const path = await SessionManager.findById(process.cwd(), "team.1", dir);
	if (!path) throw new Error("Named session was not persisted");
	expect(await SessionManager.preview(path)).toContainEqual(
		expect.objectContaining({
			type: "session_info",
			name: "Project review",
		}),
	);
	await expect(run(["--tools", "read,-write", "mixed"])).rejects.toMatchObject({
		stderr: expect.stringContaining("cannot mix plain names"),
	});
}, 25_000);

it("routes package and credential commands without starting a session", async () => {
	const { run, faux } = await fixture();
	const list = run(["list"]);
	expect(await list.done).toBe(0);
	expect(list.stderr.text()).toBe("");
	const auth = run(["auth", "check", "--provider", faux.provider.id, "--json"]);
	expect(await auth.done).toBe(0);
	expect(JSON.parse(auth.stdout.text())).toEqual({ status: "ready", provider: faux.provider.id });
	expect(faux.state.callCount).toBe(0);
});

it.each([false, true])("isolates an explicit one-shot provider with a trust gate present: %s", async (gated) => {
	const { cwd, agentDir, baseArgs, faux, run } = await fixture([fauxAssistantMessage("selected provider")]);
	if (gated) {
		await writeFile(join(cwd, "AGENTS.md"), "Project context");
		await new TrustStore(agentDir).setProjectTrust(cwd, true);
	}
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: { unrelated: { apiKey: "$UNRELATED_API_KEY" }, invalid: { models: true } },
		}),
	);
	const unrelated = fauxProvider({ provider: "unrelated" });
	const createUnrelated = vi.fn(() => unrelated.provider);
	const readUnrelatedCatalog = vi.spyOn(unrelated.provider, "getAllModels");
	const env = vi.fn(async (name: string) => (name === "UNRELATED_API_KEY" ? "ambient" : undefined));
	const result = run([...baseArgs, "--no-session", "go"], {
		modelOptions: {
			providerFactories: { [faux.provider.id]: () => faux.provider, unrelated: createUnrelated },
			authContext: { env, fileExists: async () => false },
		},
		extensionFactories: [
			(pi) => {
				pi.registerProvider(unrelated.provider);
				pi.registerVirtualModel({
					provider: "unrelated",
					id: "virtual",
					name: "Virtual",
					route: () => {
						throw new Error("This test does not invoke the unrelated provider");
					},
				});
			},
		],
	});
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toBe("selected provider\n");
	expect(result.stderr.text()).toBe("");
	expect(env.mock.calls.flat()).not.toContain("UNRELATED_API_KEY");
	expect(createUnrelated).not.toHaveBeenCalled();
	expect(readUnrelatedCatalog).not.toHaveBeenCalled();
});

it("passes the global context folding setting to the one-shot runtime", async () => {
	const { agentDir, baseArgs, run } = await fixture([fauxAssistantMessage("fold setting applied")]);
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "settings.json"), '{"contextFolding":false}');
	const prompt = vi.fn();
	const result = run([...baseArgs, "--no-session", "go"], {
		extensionFactories: [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					prompt(event.systemPrompt, pi.getActiveTools());
				});
			},
		],
	});
	expect(await result.done).toBe(0);
	expect(prompt).toHaveBeenCalledOnce();
	const [system, tools] = prompt.mock.calls[0] ?? [];
	expect(system).not.toContain("context_fold");
	expect(tools).not.toContain("context_fold");
});

it("lists models with the resource trust probe and keeps extension, tool and session modules unloaded when discovery is disabled", async () => {
	const { agentDir } = await fixture();
	const child = spawn(process.execPath, ["src/cli.ts", "--offline", "--no-extensions", "--list-models"], {
		env: { ...process.env, NODE_DEBUG: "esm", NOTAGENT_LITE_AGENT_DIR: agentDir },
	});
	const closed = once(child, "close");
	const entries = new Set<string>();
	createInterface({ input: child.stderr }).on("line", (line) => {
		for (const match of line.matchAll(/[/\\]src[/\\](models|resources|tools|session|extensions)[/\\]index\.ts/g)) {
			if (match[1]) entries.add(match[1]);
		}
	});
	let stdout = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stdin.end();
	expect(await closed).toEqual([0, null]);
	expect(stdout).toMatch(/provider|available models/i);
	expect([...entries].sort()).toEqual(["models", "resources"]);
});

it.each([
	{ tokens: ["--sample", "split", "--enabled"], expected: "split,true" },
	{ tokens: ["--sample=equals", "--enabled=false"], expected: "equals,false" },
])("makes $expected available when an extension factory registers its provider", async ({ tokens, expected }) => {
	const { run } = await fixture();
	const result = run(["--offline", "--no-session", "--provider", "factory", "--model", "demo", ...tokens, "go"], {
		extensionFactories: [
			(pi) => {
				pi.registerFlag("sample", { type: "string", default: "default" });
				pi.registerFlag("enabled", { type: "boolean", default: false });
				const faux = fauxProvider({ provider: "factory", models: [{ id: "demo" }] });
				faux.setResponses([fauxAssistantMessage(`${pi.getFlag("sample")},${pi.getFlag("enabled")}`)]);
				pi.registerProvider(faux.provider);
			},
		],
	});
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toBe(`${expected}\n`);
});
