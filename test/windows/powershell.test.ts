import { win32 } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { captureOwned } from "../../src/process/index.ts";
import { createPowerShellToolDefinition, resolveShellBackend, type ShellBackend } from "../../src/tools/index.ts";
import { windowsOnly } from "../platform.ts";

const cwd = process.cwd();
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const native = (source: string) => `& ${quote(process.execPath)} -e ${quote(source)}`;

const core =
	process.platform === "win32"
		? await resolveShellBackend({ shell: "pwsh" }).catch((error: unknown) => {
				// Only allow a missing binary on developer machines. CI provides both editions.
				if (!process.env.CI && error instanceof Error && error.message === "Could not resolve shell pwsh") {
					process.stdout.write("Skipping PowerShell 7 transport tests: pwsh.exe is not installed.\n");
					return undefined;
				}
				throw error;
			})
		: undefined;

windowsOnly("requires Windows").suite("Windows PowerShell discovery and transport", () => {
	for (const { dialect, edition, version } of [
		{ dialect: "pwsh", edition: "Core", version: /^7\.\d+$/ },
		{ dialect: "powershell", edition: "Desktop", version: /^5\.1$/ },
	] as const) {
		describe.skipIf(dialect === "pwsh" && !core)(`${dialect}.exe`, () => {
			let backend: ShellBackend | undefined;

			beforeAll(async () => {
				backend = dialect === "pwsh" ? core : await resolveShellBackend({ shell: dialect });
			});

			function run(script: string) {
				if (!backend) throw new Error(`Shell discovery did not return ${dialect}.exe`);
				return captureOwned(backend.run(script, { cwd, timeoutMs: 8_000 }), 16_384);
			}

			// Put the executable name in each case so a Windows CI failure identifies the edition.
			test(`discovers ${dialect}.exe and reports its edition and version`, async () => {
				expect(backend).toMatchObject({ dialect, version: expect.stringMatching(version) });
				expect(win32.basename(backend?.executable ?? "").toLowerCase()).toBe(`${dialect}.exe`);
				if (dialect === "pwsh") expect(await resolveShellBackend({})).toMatchObject({ dialect: "pwsh" });
				const result = await run("[Console]::Write($PSVersionTable.PSEdition)");
				expect(result.outcome, JSON.stringify(result)).toEqual({ kind: "exited", code: 0, drained: true });
				expect(result.stdout).toBe(edition);
			});

			test(`${dialect}.exe preserves quotes, newlines and Unicode in a script over 32,767 characters`, async () => {
				const script = `# ${"x".repeat(40_000)}\n[Console]::WriteLine('café ''quoted''')\n[Console]::Write('漢字')`;
				const result = await run(script);
				expect(result.outcome, JSON.stringify(result)).toEqual({ kind: "exited", code: 0, drained: true });
				expect(result.stdout.replaceAll("\r\n", "\n")).toBe("café 'quoted'\n漢字");
				expect(result.stderr).toBe("");
			});

			test.each([
				["an explicit exit", "exit 7", 7],
				["a parse error", "Get-Item |", 1],
				["a failing final native command", native("process.exit(23)"), 23],
				["a successful cmdlet after a failing native command", `${native("process.exit(23)")}; Write-Output 'ok'`, 0],
			] as const)(`${dialect}.exe reports the exit code for %s`, async (scenario, script, code) => {
				const result = await run(script);
				expect(result.outcome, `${scenario}: ${JSON.stringify(result)}`).toEqual({
					kind: "exited",
					code,
					drained: true,
				});
				if (scenario === "a parse error") expect(result.stderr).toMatch(/empty pipe element/i);
				if (code === 0) expect(result.stdout.trim()).toBe("ok");
			});

			test(`${dialect}.exe captures native UTF-8 stdout and stderr while preserving success`, async () => {
				const result = await run(native("process.stdout.write('café 漢字'); process.stderr.write('grüße 世界')"));
				expect(result.outcome, JSON.stringify(result)).toEqual({ kind: "exited", code: 0, drained: true });
				expect(result.stdout.trimEnd()).toBe("café 漢字");
				expect(result.stderr).toContain("grüße 世界");
			});

			test(`${dialect}.exe keeps native stderr from failing a redirected pipeline`, async () => {
				const result = await run(`${native("console.error('native diagnostic')")} 2>&1 | Select-Object -Last 1`);
				expect(result.outcome, JSON.stringify(result)).toEqual({ kind: "exited", code: 0, drained: true });
				expect(result.stdout + result.stderr).toContain("native diagnostic");
			});

			if (dialect === "powershell") {
				test("powershell.exe preserves a downstream error after redirected native stderr", async () => {
					const result = await run(
						`${native("console.error('native diagnostic')")} 2>&1 | ForEach-Object { Write-Error 'downstream failure' }`,
					);
					expect(result.outcome, JSON.stringify(result)).toEqual({ kind: "exited", code: 1, drained: true });
					expect(result.stderr).toContain("downstream failure");
				});
			}
		});
	}

	test("runs a command through the powershell tool and returns its actual exit code", async () => {
		const tool = await createPowerShellToolDefinition(cwd);
		expect(tool.name).toBe("powershell");
		const result = await tool.execute("windows-shell", { command: "Write-Output 'Windows café'; exit 7" });
		expect(result).toMatchObject({
			isError: true,
			structuredContent: { exit_code: 7, output: expect.stringContaining("Windows café") },
		});
	});
});
