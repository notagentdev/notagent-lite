import { spawn } from "node:child_process";
import { access, rm } from "node:fs/promises";
import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { ConfigValueResolver } from "../../../src/config/index.ts";
import { HookDispatcher } from "../../../src/hooks/index.ts";
import { captureOwned, processHost } from "../../../src/process/index.ts";
import { createShellResolver, deferShellBackend, resolveShellBackend } from "../../../src/tools/shell/index.ts";
import { runPowerShell } from "../../../src/tools/shell/powershell.ts";
import { declaration, workspace } from "../../hooks/helpers.ts";

const cwd = workspace();
const realShell = await resolveShellBackend({ shell: "pwsh" }).catch(() => undefined);

it.skipIf(!realShell).each(["$input | ConvertFrom-Json", "[Console]::In.ReadToEnd() | ConvertFrom-Json"])(
	"denies a PowerShell hook using %s to read the real payload",
	async (readPayload) => {
		if (!realShell) throw new Error("PowerShell 7 is required");
		const hook = declaration(
			"PreToolUse",
			`$eventBody = ${readPayload}
if ($eventBody.tool_input.command -eq 'écrire') {
	'{"hook_output":{"decision":"deny","reason":"protected command"}}'
}
exit 0`,
		);
		const dispatch = new HookDispatcher({ cwd: cwd(), backend: realShell, hooks: [hook] });
		const event = { event: "PreToolUse", tool_name: "powershell", tool_call_id: "tool" } as const;
		expect(await dispatch.dispatch({ ...event, tool_input: { command: "écrire" } })).toEqual({
			status: "completed",
			decision: "deny",
			reason: "protected command",
			diagnostics: [],
		});
		expect(await dispatch.dispatch({ ...event, tool_input: { command: "read" } })).toMatchObject({
			decision: "abstain",
		});
	},
);

it.skipIf(!realShell)("preserves byte-exact stdin for a native program invoked by PowerShell", async () => {
	if (!realShell) throw new Error("PowerShell 7 is required");
	const script = `& '${process.execPath.replaceAll("'", "''")}' -e 'process.stdin.pipe(process.stdout)'`;
	const stdin = '{"value":"Größe 😀"}\n';
	const result = await captureOwned(realShell.run(script, { cwd: cwd(), stdin }), 1024);
	expect(result.stdout).toBe(stdin);
	expect(result.outcome).toMatchObject({ kind: "exited", code: 0, drained: true });
});

it.skipIf(!realShell)("renders PowerShell errors as plain text at the user command", async () => {
	if (!realShell) throw new Error("PowerShell 7 is required");
	const script = "Write-Error 'boom'\nGet-Item -LiteralPath './notagent-lite-missing'\n";
	const result = await captureOwned(realShell.run(script, { cwd: cwd() }), 2048);
	expect(result.outcome).toMatchObject({ kind: "exited", code: 1 });
	expect(result.stderr).toContain("Write-Error: boom");
	expect(result.stderr).toContain("Get-Item -LiteralPath './notagent-lite-missing'");
	expect(result.stderr).not.toMatch(/\x1b|[Ss]cript[Bb]lock|\$notagentLiteUserScript/);
});

it.skipIf(!realShell)("runs Unicode command values through one configured Windows PowerShell backend", async () => {
	if (!realShell) throw new Error("PowerShell 7 is required");
	const executable = realShell.executable;
	const windowsCwd = win32.join("D:\\", "workspace");
	const candidate = win32.join(windowsCwd, "bin", "pwsh.exe");
	const calls: { file: string; args: readonly string[] }[] = [];
	const selection = { shellPath: ".\\bin\\pwsh.exe" };
	const resolveShell = createShellResolver(selection, "win32", {
		cwd: windowsCwd,
		env: { Path: "D:\\unused" },
		arch: "x64",
		async access(path, mode) {
			expect(path).toBe(candidate);
			await access(executable, mode);
		},
		spawn(file, args, options) {
			calls.push({ file, args });
			return spawn(executable, args, { ...options, cwd: cwd() });
		},
	});
	const values = new ConfigValueResolver({
		cwd: windowsCwd,
		shell: deferShellBackend(resolveShell, selection, "win32"),
	});
	const command = "$env:TEST_VALUE + ' ✓'";
	expect(await values.resolve(`!${command}`, undefined, { TEST_VALUE: "Größe" })).toBe("Größe ✓");
	expect(await values.resolve("!'second'")).toBe("second");
	expect(calls.map(({ file }) => file)).toEqual([candidate, candidate, candidate]);
	expect(calls[1]?.args.join(" ")).not.toContain(command);
});

it.skipIf(!realShell)(
	"retries temporary PowerShell cleanup and reports exhausted cleanup outside command stderr",
	async () => {
		if (!realShell) throw new Error("PowerShell 7 is required");
		const lock = Object.assign(new Error("injected temp-directory lock"), { code: "EBUSY" });
		const report = vi.fn();
		const remove = vi.fn<typeof rm>().mockImplementation(async (directory, options) => {
			expect(options).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			// Inject the transient failure into the rm operation, then let it remove the real directory.
			const attempt = vi
				.fn<() => Promise<void>>()
				.mockRejectedValueOnce(lock)
				.mockImplementation(() => rm(directory, options));
			for (let count = 0; ; count++) {
				try {
					await attempt();
					break;
				} catch (error) {
					if (count >= (options?.maxRetries ?? 0) || error !== lock) throw error;
				}
			}
			expect(attempt).toHaveBeenCalledTimes(2);
		});
		const run = () =>
			captureOwned(
				runPowerShell(realShell.executable, "'success'", { cwd: cwd() }, processHost, { remove, report }),
				1024,
			);
		const success = await run();
		expect(success.stdout.trim()).toBe("success");
		expect(success.stderr).toBe("");
		expect(report).not.toHaveBeenCalled();

		remove.mockImplementationOnce(async (directory, options) => {
			await rm(directory, options);
			throw lock;
		});
		const failure = await run();
		expect(failure.stdout.trim()).toBe("success");
		expect(failure.stderr).toBe("");
		expect(report).toHaveBeenCalledWith(expect.stringContaining(lock.message));
	},
);

it("aborts a pending shell invocation while leaving shared discovery available", async () => {
	const choice = Promise.withResolvers<Awaited<ReturnType<typeof resolveShellBackend>>>();
	const discover = vi.fn(() => choice.promise);
	const deferred = deferShellBackend(discover, { shell: process.platform === "win32" ? undefined : "bash" });
	const controller = new AbortController();
	const cancelled = deferred.run("cancelled", { cwd: cwd(), signal: controller.signal });
	controller.abort();
	expect(await (await cancelled).done).toEqual({ kind: "aborted" });

	const backend = await resolveShellBackend(process.platform === "win32" ? {} : { shell: "bash" });
	const run = vi.fn(backend.run);
	const active = deferred.run(process.platform === "win32" ? "'ready'" : "printf ready", { cwd: cwd() });
	choice.resolve({ ...backend, run });
	expect((await captureOwned(await active, 128)).stdout.trim()).toBe("ready");
	expect(run).toHaveBeenCalledOnce();
});
