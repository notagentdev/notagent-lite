import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { fixture } from "./fixture.ts";

const exec = promisify(execFile);

it("starts the Node binary for --help and --version without reading settings", async () => {
	const env = { ...process.env, BPI_AGENT_DIR: join(process.cwd(), "package.json") };
	const [version, help, manifestText] = await Promise.all([
		exec(process.execPath, ["src/cli.ts", "--version"], { env }),
		exec(process.execPath, ["src/cli.ts", "--help"], { env }),
		readFile(new URL("../../package.json", import.meta.url), "utf8"),
	]);
	const manifest: { version: string } = JSON.parse(manifestText);
	expect(version).toEqual({ stdout: `${manifest.version}\n`, stderr: "" });
	expect(help.stderr).toBe("");
	expect(help.stdout).toContain("Usage: bpi");
	expect(help.stdout).toContain("--list-models");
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
		{ env: { ...process.env, BPI_AGENT_DIR: agentDir }, timeout: 10_000 },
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
