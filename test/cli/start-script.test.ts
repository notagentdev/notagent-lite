import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { VERSION } from "../../src/config/index.ts";
import { posixOnly } from "../platform.ts";

const run = promisify(execFile);
// Each test starts the program from its sources up to three times. CI measured up to 11 s on Windows and over 15 s
// on Ubuntu with Node 22 for start.ps1, so the default 15 s test limit has no margin.
const SCRIPT_TIMEOUT = 60_000;
const root = fileURLToPath(new URL("../..", import.meta.url));
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5 })),
	);
});

/** A working directory, an agent directory and an extension that reports two variables when it loads. */
async function workspace() {
	const directory = await mkdtemp(join(tmpdir(), "nal-start-"));
	directories.push(directory);
	await mkdir(join(directory, "agent"));
	const extension = join(directory, "report.ts");
	await writeFile(
		extension,
		'export default function report(): void {\n\tprocess.stderr.write("KEY=" + (process.env.OPENAI_API_KEY ?? "unset") + " KEEP=" + (process.env.NAL_KEEP ?? "unset") + "\\n");\n}\n',
	);
	const env = {
		// PowerShell on Windows resolves bare executable names using PATHEXT.
		PATH: process.env.PATH ?? process.env.Path,
		PATHEXT: process.env.PATHEXT,
		SystemRoot: process.env.SystemRoot,
		HOME: directory,
		USERPROFILE: directory,
		NOTAGENT_LITE_AGENT_DIR: join(directory, "agent"),
		OPENAI_API_KEY: "fixture-key",
		NAL_KEEP: "kept",
	};
	return { directory, extension, env };
}

async function pwshAvailable(): Promise<boolean> {
	try {
		await run("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"]);
		return true;
	} catch {
		return false;
	}
}

posixOnly("start.sh is a bash script").suite("start.sh", () => {
	const script = join(root, "start.sh");

	it("runs the program from the sources, from any working directory", async () => {
		const { directory, env } = await workspace();
		const { stdout } = await run(script, ["--version"], { cwd: directory, env });
		expect(stdout.trim()).toBe(VERSION);
	});

	it("keeps the environment by default and removes the providers' credential variables with --no-env", {
		timeout: SCRIPT_TIMEOUT,
	}, async () => {
		const { directory, extension, env } = await workspace();
		const kept = await run(script, ["-e", extension, "--help"], { cwd: directory, env });
		expect(kept.stderr).toContain("KEY=fixture-key KEEP=kept");
		const removed = await run(script, ["--no-env", "-e", extension, "--help"], { cwd: directory, env });
		expect(removed.stderr).toContain("KEY=unset KEEP=kept");
		expect(removed.stderr).toContain("Running without provider credentials from the environment.");
		expect(removed.stdout).toContain("Usage: notagent-lite");
	});
});

it("start.ps1 does the same under PowerShell", { timeout: SCRIPT_TIMEOUT }, async (context) => {
	if (!(await pwshAvailable())) context.skip("requires pwsh");
	const { directory, extension, env } = await workspace();
	const script = join(root, "start.ps1");
	const pwsh = (...args: string[]) =>
		run("pwsh", ["-NoLogo", "-NoProfile", "-File", script, ...args], { cwd: directory, env });
	expect((await pwsh("--version")).stdout.trim()).toBe(VERSION);
	expect((await pwsh("-e", extension, "--help")).stderr).toContain("KEY=fixture-key KEEP=kept");
	const removed = await pwsh("--no-env", "-e", extension, "--help");
	expect(removed.stderr).toContain("KEY=unset KEEP=kept");
	expect(removed.stdout).toContain("Usage: notagent-lite");
});
