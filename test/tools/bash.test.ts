import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createBashTool, createBashToolDefinition, createLocalBashOperations } from "../../src/tools/bash.ts";
import { resolveShellBackend } from "../../src/tools/shell/index.ts";
import type { BashOperations } from "../../src/tools/types.ts";
import { posixOnly } from "../platform.ts";

const cwd = process.cwd();

posixOnly("runs a real Bash shell with POSIX commands").suite("Bash tool on a real shell", () => {
	test("describes the probed shell and returns streaming output and nonzero status", async () => {
		const tool = await createBashToolDefinition(cwd, { shellCommandPrefix: "export VALUE=hello" });
		const updates: string[] = [];
		expect(tool.description).toContain(cwd);
		expect(tool.description).toMatch(/bash \d+\.\d+.*stdin is closed.*seconds.*50KB/);
		const result = await tool.execute(
			"a",
			{ command: 'printf "$VALUE"; printf stderr >&2; exit 7' },
			undefined,
			(update) => {
				updates.push(...update.content.flatMap((block) => (block.type === "text" ? [block.text] : [])));
			},
		);
		expect(updates.join(" ")).toContain("hello");
		expect(result).toMatchObject({
			isError: true,
			details: undefined,
			structuredContent: { truncated: false, exit_code: 7 },
		});
		expect(JSON.stringify(result.content)).toContain("Command exited with code 7");
	});

	test("returns model tail and full output while capping programmatic results", async () => {
		const tool = await createBashToolDefinition(cwd);
		const command = 'printf "head\\n"; yes letter | head -c 1500000; printf "\\ntail\\n"';
		const result = await tool.execute("b", { command });
		const path = result.details?.fullOutputPath;
		if (!path) throw new Error("Missing full output path");
		try {
			expect(result.structuredContent).toMatchObject({
				exit_code: 0,
				truncated: true,
				full_output_path: path,
				output: expect.stringMatching(/^head\n[\s\S]+bytes omitted[\s\S]+tail\n$/),
			});
			expect(result.details?.truncation).toMatchObject({ truncated: true, truncatedBy: "lines", outputLines: 2000 });
			const raw = await readFile(path, "utf8");
			expect(raw).toMatch(/^head\n[\s\S]+\ntail\n$/);
			expect(raw.length).toBe(1500011);
		} finally {
			await unlink(path);
		}
	});

	test("includes partial output with timeout and distinguishes a pre-aborted call", async () => {
		const tool = await createBashToolDefinition(cwd);
		await expect(tool.execute("c", { command: "printf ready; sleep 3", timeout: 0.25 })).rejects.toThrow(
			"ready\n\nCommand timed out after 0.25 seconds",
		);
		await expect(tool.execute("d", { command: ":" }, AbortSignal.abort())).rejects.toThrow("Command aborted");
		await expect(tool.execute("e", { command: ":", timeout: Infinity })).rejects.toThrow("Invalid timeout");
	});

	test("exposes the compatible tool wrapper and local pluggable operations", async () => {
		const result = await createBashTool(cwd).execute("f", { command: "printf wrapper" });
		expect(result.content).toEqual([{ type: "text", text: "wrapper" }]);
		const chunks: Buffer[] = [];
		const ops = createLocalBashOperations({ shellCommandPrefix: "export VALUE=operation" });
		expect(await ops.exec('printf "$VALUE"; exit 3', cwd, { onData: (data) => chunks.push(data) })).toEqual({
			exitCode: 3,
		});
		expect(Buffer.concat(chunks).toString()).toBe("operation");
	});
});

test("delegates to extension operations with a spawn hook, prefix and streamed chunks", async () => {
	const tool = await createBashToolDefinition(cwd, {
		commandPrefix: "prefix",
		spawnHook: (spawn) => ({ ...spawn, command: `${spawn.command}\nrewritten`, cwd: "remote-root" }),
		operations: {
			async exec(command, remoteCwd, { onData, timeout }) {
				expect(command).toBe("prefix\ncommand\nrewritten");
				expect(remoteCwd).toBe("remote-root");
				expect(timeout).toBe(5);
				onData(Buffer.from("remote output"));
				return { exitCode: 0 };
			},
		},
	});
	expect((await tool.execute("g", { command: "command", timeout: 5 })).structuredContent).toMatchObject({
		output: "remote output",
		exit_code: 0,
	});
});

posixOnly("requires Bash background jobs and POSIX printf and sleep").test(
	"The shell tool reports incomplete output when a descendant outlives pipe drain",
	async () => {
		const shell = await resolveShellBackend({ shell: "bash" });
		const tool = await createBashToolDefinition(cwd, {
			backend: {
				...shell,
				run: (script, options) => shell.run(script, { ...options, drainMs: 40 }),
			},
		});
		const result = await tool.execute("1", { command: "printf ready; (sleep 1; printf late) &" });
		expect(result.structuredContent).toMatchObject({
			exit_code: 0,
			output: "ready",
			truncated: false,
			output_incomplete: true,
		});
		expect(result.details).toMatchObject({ outputIncomplete: true });
		expect(result.content).toEqual([
			{ type: "text", text: expect.stringMatching(/descendant kept a pipe open\.\]\s+\[.*left running were stopped/) },
		]);
	},
);

test("prepends the injected agent bin directory to the shell environment", async () => {
	const agentDir = join(cwd, "custom-agent");
	let first: string | undefined;
	const tool = await createBashToolDefinition(cwd, {
		agentDir,
		operations: {
			async exec() {
				return { exitCode: 0 };
			},
		},
		spawnHook: (spawn) => {
			const path = Object.entries(spawn.env).find(([key]) => key.toLowerCase() === "path")?.[1];
			first = path?.split(process.platform === "win32" ? ";" : ":")[0];
			return spawn;
		},
	});
	await tool.execute("1", { command: "unused" });
	expect(first).toBe(join(agentDir, "bin"));
});

test("keeps the head and tail with a save error when the shell preview cannot spool", async () => {
	const tool = await createBashToolDefinition(cwd, {
		shellPreview: true,
		operations: {
			async exec(command, directory, { onData }) {
				await onData(Buffer.from(Array.from({ length: 3000 }, (_, i) => `row ${i + 1}`).join("\n")));
				return { exitCode: 0 };
			},
		},
	});
	const unusable = join(cwd, "package.json", "temp");
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, unusable);
	try {
		const result = await tool.execute("log", { command: "list" });
		expect(result.details?.fullOutputPath).toBeUndefined();
		expect(result.details?.fullOutputError).toBeTruthy();
		expect(result.content).toEqual([
			{
				type: "text",
				text: expect.stringMatching(/^row 1\n[\s\S]*omitted[\s\S]*\nrow 3000$/),
			},
			{
				type: "text",
				text: expect.stringContaining(`Could not save the full output: ${result.details?.fullOutputError}`),
			},
		]);
	} finally {
		vi.unstubAllEnvs();
	}
});

function scripted(output: string, exitCode: number): BashOperations {
	return {
		async exec(command, directory, { onData }) {
			if (output) await onData(Buffer.from(output));
			return { exitCode };
		},
	};
}

test("offers quiet only with the quietShell experiment and tells the model when to use it", async () => {
	const off = await createBashToolDefinition(cwd, { operations: scripted("", 0) });
	const on = await createBashToolDefinition(cwd, { quietShell: true, operations: scripted("", 0) });
	expect(Object.keys(off.parameters.properties)).not.toContain("quiet");
	expect(off.promptGuidelines?.join(" ")).not.toContain("quiet");
	expect(Object.keys(on.parameters.properties)).toContain("quiet");
	expect(on.promptGuidelines?.join(" ")).toContain("Set `quiet: true`");
	expect(on.description).toContain("With `quiet` a successful foreground command returns only ok");
	const ignored = await off.execute("ignored", { command: "list", quiet: true });
	expect(ignored.content).toEqual([{ type: "text", text: "(no output)" }]);
});

test("returns ok for a quiet success and keeps the output in a file", async () => {
	const output = "added 3 packages\naudited 120 packages\n";
	const tool = await createBashToolDefinition(cwd, { quietShell: true, operations: scripted(output, 0) });
	const result = await tool.execute("install", { command: "npm install", quiet: true });
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	const path = /saved to (.+)\)$/.exec(text)?.[1];
	if (!path) throw new Error(`Missing saved path in ${text}`);
	try {
		expect(result.content).toEqual([{ type: "text", text: `ok (2 lines of output saved to ${path})` }]);
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({ output, exit_code: 0 });
		expect(await readFile(path, "utf8")).toBe(output);
	} finally {
		await unlink(path);
	}
	const silent = await createBashToolDefinition(cwd, { quietShell: true, operations: scripted("", 0) });
	expect((await silent.execute("mkdir", { command: "mkdir out", quiet: true })).content).toEqual([
		{ type: "text", text: "ok" },
	]);
});

test("returns the full output of a quiet command that fails", async () => {
	const tool = await createBashToolDefinition(cwd, {
		quietShell: true,
		operations: scripted("npm ERR! missing script: build\n", 1),
	});
	const result = await tool.execute("build", { command: "npm run build", quiet: true });
	expect(result.isError).toBe(true);
	expect(result.content).toEqual([
		{ type: "text", text: "npm ERR! missing script: build\n\n\nCommand exited with code 1" },
	]);
});

test("guides the model to shell edits only with the shellEdits setting", async () => {
	const off = await createBashToolDefinition(cwd, { operations: scripted("", 0) });
	const on = await createBashToolDefinition(cwd, { shellEdits: true, operations: scripted("", 0) });
	expect(off.promptGuidelines?.join(" ")).not.toContain("mechanical file changes");
	expect(on.promptGuidelines?.join(" ")).toContain("Make small, mechanical file changes with a short shell command");
});
