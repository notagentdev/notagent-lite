import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { TrustStore } from "../../src/config/index.ts";
import { posixOnly } from "../platform.ts";
import { fixture } from "./fixture.ts";

const exec = promisify(execFile);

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
}, 10_000);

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
