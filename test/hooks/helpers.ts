import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import type { HookDeclaration, HookEvent } from "../../src/hooks/index.ts";
import { spawnOwned } from "../../src/process/index.ts";
import type { ShellBackend } from "../../src/tools/index.ts";

export function workspace() {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "nal-hooks-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});
	return () => directory;
}

const windows = process.platform === "win32";
const shell = windows ? process.env.ComSpec || "cmd.exe" : "/bin/sh";

export const backend: ShellBackend = {
	dialect: windows ? "powershell" : "bash",
	executable: shell,
	version: process.version,
	run: (script, options) =>
		windows
			? spawnOwned(shell, ["/d", "/c", "%NOTAGENT_LITE_HOOK_TEST_COMMAND%"], {
					...options,
					env: { ...(options.env ?? process.env), NOTAGENT_LITE_HOOK_TEST_COMMAND: script },
				})
			: spawnOwned(shell, ["-c", script], options),
};

export function command(source: string): string {
	const encoded = Buffer.from(source).toString("base64");
	const node = windows ? `"${process.execPath}"` : `exec '${process.execPath.replaceAll("'", "'\\''")}'`;
	return `${node} -e "eval(Buffer.from(process.argv[1],'base64').toString())" ${encoded}`;
}

export function emit(output: string, code = 0, stderr = ""): string {
	return command(
		`process.stdout.write(${JSON.stringify(output)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`,
	);
}

export function declaration(
	event: HookEvent,
	shellCommand: string,
	options: Partial<HookDeclaration> = {},
): HookDeclaration {
	return { event, command: shellCommand, source: "test/hooks.json", timeout_ms: 5_000, ...options };
}
