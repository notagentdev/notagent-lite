import { spawn } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { captureOwned } from "../../src/process/index.ts";
import {
	createLocalPowerShellOperations,
	createPowerShellTool,
	createPowerShellToolDefinition,
} from "../../src/tools/powershell.ts";
import { resolveShellBackend, type ShellBackend, type ShellDiscovery } from "../../src/tools/shell/index.ts";
import { ShellTaskManager, type ShellTaskSnapshot } from "../../src/tools/tasks/manager.ts";

const cwd = process.cwd();
const noPrefix = { shell: "pwsh" };
const executableName = process.platform === "win32" ? "pwsh.exe" : "pwsh";
const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
let available = false;
for (const path of paths) {
	try {
		await access(join(path, executableName));
		available = true;
		break;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))) throw error;
	}
}

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
const nativeFailure = `& ${quote(process.execPath)} -e 'process.exit(23)'`;
const nativeStderr = `& ${quote(process.execPath)} -e 'console.error(String.fromCodePoint(28450))'`;
const suite = available ? describe : describe.skip;

suite(available ? "PowerShell on local pwsh" : "PowerShell skipped because pwsh is not on PATH", () => {
	let backend: ShellBackend;
	beforeAll(async () => {
		backend = await resolveShellBackend({ shell: "pwsh", shellCommandPrefix: "$prefix = '設定'" });
	});

	test("delivers a multi-line, quoted script over 40 KB and preserves UTF-8", async () => {
		const script = `# ${"中".repeat(20000)}\n[Console]::WriteLine($prefix)\n[Console]::WriteLine('café ''quoted''')\n[Console]::Error.Write('漢')`;
		expect(Buffer.byteLength(script)).toBeGreaterThan(40 * 1024);
		const result = await captureOwned(backend.run(script, { cwd }), 1000);
		expect(result.stdout.replaceAll("\r\n", "\n")).toBe("設定\ncafé 'quoted'\n");
		expect(result.stderr).toBe("漢");
		expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
	});

	test("reports a detached PowerShell script using the same task log and completion contract", async () => {
		const notices: ShellTaskSnapshot[] = [];
		const tasks = new ShellTaskManager((result) => notices.push(result), vi.fn());
		let path: string | undefined;
		try {
			const tool = createPowerShellToolDefinition(cwd, { backend, session: { tasks } });
			const result = await tool.execute("background", {
				command: "[Console]::Write('PowerShell log'); exit 17",
				description: "PowerShell task",
				run_in_background: true,
			});
			path = result.details?.fullOutputPath;
			if (!path) throw new Error("Background PowerShell task did not produce a log path");
			await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 5_000 });
			expect(notices[0]?.task).toMatchObject({ id: result.details?.taskId, status: "failed", exitCode: 17 });
			expect(await readFile(path, "utf8")).toBe("PowerShell log");
		} finally {
			await tasks.close();
			if (path) await rm(path, { force: true });
		}
	});

	test.each([
		["explicit exit", "exit 7", 7],
		["parse error", "Get-Item |", 1],
		["terminating error", "throw 'deliberate failure'", 1],
		["native failure as the last statement", nativeFailure, 23],
		["native failure followed by a successful cmdlet", `${nativeFailure}; Write-Output 'ok'`, 0],
		["successful native stderr through a redirected pipeline", `${nativeStderr} 2>&1 | Select-Object -Last 1`, 0],
		["a standalone non-terminating cmdlet error", "Write-Error 'non-terminating'", 1],
		["native failure followed by a trailing comment", `${nativeFailure} # trailing comment`, 23],
		["native failure in a named end block", `end { ${nativeFailure} }`, 23],
	])("reports the exit code for %s", async (name, script, code) => {
		const shell = await resolveShellBackend(noPrefix);
		const result = await captureOwned(shell.run(script, { cwd }), 10000);
		expect(result.outcome, name).toEqual({ kind: "exited", code, drained: true });
	});

	test("An earlier native status is not reused for a final PowerShell cmdlet error", async () => {
		const result = await captureOwned(backend.run(`${nativeFailure}; Write-Error 'unrelated'`, { cwd }), 1000);
		expect(result.outcome).toMatchObject({ kind: "exited", code: 1 });
	});

	test("A PowerShell cmdlet error is captured as readable stderr", async () => {
		const result = await captureOwned(
			backend.run("Write-Error 'directory missing'; Write-Output 'continued'", { cwd }),
			1000,
		);
		expect(result.stderr).toContain("directory missing");
		expect(result.stderr).not.toMatch(/CLIXML|<Objs/);
		expect(result.stdout.trim()).toBe("continued");
		expect(result.outcome).toMatchObject({ kind: "exited", code: 0 });
	});

	test("sets the three UTF-8 encodings without a BOM and passes stdin through", async () => {
		const script = `
			[Console]::WriteLine([Console]::InputEncoding.WebName)
			[Console]::WriteLine([Console]::OutputEncoding.GetPreamble().Length)
			[Console]::WriteLine($OutputEncoding.GetPreamble().Length)
			[Console]::Write([Console]::ReadLine())
		`;
		const result = await captureOwned(backend.run(script, { cwd, stdin: "grüße 世界\n" }), 1000);
		expect(result.stdout.replaceAll("\r\n", "\n")).toBe("utf-8\n0\n0\ngrüße 世界");
		expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
	});

	test("removes private script files after cancellation and normal completion", async () => {
		const created: { path: string; args: readonly string[] }[] = [];
		const discovery: ShellDiscovery = {
			access,
			arch: process.arch,
			env: process.env,
			cwd,
			spawn(file, args, options) {
				const path = options.env?.NOTAGENT_LITE_POWERSHELL_SCRIPT;
				if (path !== undefined) created.push({ path, args });
				return spawn(file, args, options);
			},
		};
		const shell = await resolveShellBackend(noPrefix, process.platform, discovery);
		const complete = await captureOwned(shell.run("Write-Output 'script contents'", { cwd }), 100);
		expect(complete.outcome).toEqual({ kind: "exited", code: 0, drained: true });
		const controller = new AbortController();
		const child = shell.run("[Console]::WriteLine('ready'); Start-Sleep -Seconds 10", {
			cwd,
			signal: controller.signal,
		});
		child.stdout.once("data", () => controller.abort());
		expect((await captureOwned(child, 100)).outcome).toEqual({ kind: "aborted" });

		expect(created).toHaveLength(2);
		expect(created[0]?.path).not.toBe(created[1]?.path);
		for (const { path, args } of created) {
			expect(args.slice(0, 6)).toEqual([
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-OutputFormat",
				"Text",
				"-Command",
			]);
			expect(args).not.toContain("-ExecutionPolicy");
			expect(args).toEqual(created[0]?.args);
			await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
		}
	});

	test("reports timeout during a PowerShell run", async () => {
		const result = await captureOwned(backend.run("Start-Sleep -Seconds 10", { cwd, timeoutMs: 500 }), 100);
		expect(result.outcome).toEqual({ kind: "timeout" });
	});

	test("exposes the PowerShell tool and pluggable operations with the probed version", async () => {
		const tool = await createPowerShellToolDefinition(cwd, { backend });
		expect(tool.name).toBe("powershell");
		expect(tool.description).toContain(`PowerShell ${backend.version}`);
		expect(tool.description).toContain(cwd);
		const result = await tool.execute("ps", { command: "Write-Output $prefix; exit 7" });
		expect(result).toMatchObject({
			isError: true,
			structuredContent: { exit_code: 7, output: expect.stringContaining("設定") },
		});

		const toolResult = await createPowerShellTool(cwd, { backend }).execute("wrap", {
			command: "Write-Output $prefix",
		});
		expect(JSON.stringify(toolResult.content)).toContain("設定");

		const chunks: Buffer[] = [];
		const ops = createLocalPowerShellOperations({ backend });
		expect(await ops.exec("Write-Output $prefix", cwd, { onData: (data) => chunks.push(data) })).toEqual({
			exitCode: 0,
		});
		expect(Buffer.concat(chunks).toString().trim()).toBe("設定");
	});
});

test("explains Windows PowerShell 5.1 syntax, aliases, paths and exact native status", async () => {
	const backend: ShellBackend = {
		dialect: "powershell",
		executable: "powershell.exe",
		version: "5.1",
		run() {
			throw new Error("Description-only injected backend");
		},
	};
	const tool = await createPowerShellToolDefinition(cwd, { backend });
	expect(tool.description).toMatch(/Windows PowerShell 5\.1.*alias.*-LiteralPath.*exit \$LASTEXITCODE/);
});
