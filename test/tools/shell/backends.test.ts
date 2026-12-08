import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, test } from "vitest";
import { configuredSessionShell } from "../../../src/cli/startup.ts";
import { captureOwned, WINDOWS_BASH_COMMAND_VAR } from "../../../src/process/index.ts";
import {
	createCodingTools,
	getBuiltInToolNames,
	getDefaultToolNames,
	type ShellSettings,
} from "../../../src/tools/index.ts";
import { createShellResolver, resolveShellBackend, type ShellDiscovery } from "../../../src/tools/shell/index.ts";
import { posixOnly } from "../../platform.ts";

const cwd = process.cwd();

function windowsDiscovery(
	executables: Record<string, string>,
	env: NodeJS.ProcessEnv = {},
	arch: NodeJS.Architecture = "x64",
) {
	const launches: { file: string; args: readonly string[] }[] = [];
	const checked: string[] = [];
	const io: ShellDiscovery = {
		arch,
		cwd: "D:\\project",
		env: { Path: "D:\\bin", ProgramFiles: "D:\\Programs", SystemRoot: "D:\\Windows", ...env },
		async access(executable) {
			const file = String(executable);
			checked.push(file);
			if (!Object.hasOwn(executables, file)) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
		},
		spawn(file, args, options) {
			launches.push({ file, args });
			const version = executables[file];
			if (version === undefined) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
			// Keep the synthetic PATH for discovery. The real Windows child needs its host environment.
			return spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(version)})`], {
				...options,
				cwd,
				env: process.env,
			});
		},
	};
	return { checked, io, launches };
}

const pathPwsh = "D:\\bin\\pwsh.exe";
const standardPwsh = "D:\\Programs\\PowerShell\\7\\pwsh.exe";
const system51 = "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const standardGitBash = "D:\\Programs\\Git\\bin\\bash.exe";
const git = "D:\\bin\\git.exe";
const bashVersion = "notagent-lite-shell:5.2.15\n";
const pwshVersion = "notagent-lite-Core:7.6\n";

function sessionShell(io: ShellDiscovery, settings: ShellSettings = {}, platform: NodeJS.Platform = "win32") {
	return configuredSessionShell({ platform, env: io.env, shellDiscovery: io }, io.cwd, settings);
}

test("prefers a standard Git Bash installation and puts the secondary PowerShell tool immediately after Bash", async () => {
	const { io, launches } = windowsDiscovery({
		[standardGitBash]: bashVersion,
		[pathPwsh]: pwshVersion,
		[git]: "E:/Tools/Git/usr/bin/sh.exe\n",
	});
	const { shell, hookShell } = await sessionShell(io);
	const tools = createCodingTools(cwd, undefined, shell);
	expect(getBuiltInToolNames(shell)).toEqual(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
	expect(tools.map(({ name }) => name)).toEqual(["read", "bash", "powershell", "edit", "write"]);
	expect(tools[1]).toMatchObject({
		description: createCodingTools(cwd, undefined, { ...shell, secondaryPowerShell: undefined })[1]?.description,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
	});
	expect(tools[2]).toMatchObject({
		description: expect.stringContaining("accessing the registry"),
		promptSnippet: expect.stringContaining("Bash is the primary shell."),
	});
	expect(launches.map(({ file }) => file)).toEqual([pathPwsh]);
	expect(hookShell.dialect).toBe("pwsh");
});

test("finds Git Bash in a nonstandard installation through git var and keeps Windows PowerShell 5.1 available", async () => {
	const executable = "E:\\Tools\\Git\\bin\\bash.exe";
	const { io, launches } = windowsDiscovery({
		[git]: "E:/Tools/Git/usr/bin/sh.exe\n",
		[executable]: bashVersion,
		[system51]: "notagent-lite-Desktop:5.1\n",
	});
	const { shell } = await sessionShell(io);
	expect(shell).toMatchObject({
		dialect: "bash",
		secondaryPowerShell: { dialect: "powershell", executable: system51 },
	});
	expect(launches.map(({ file }) => file)).toEqual([git, system51]);
});

test("ignores WSL and other PATH Bash entries and keeps default PowerShell discovery lazy", async () => {
	const { io, checked, launches } = windowsDiscovery(
		{ "D:\\Windows\\System32\\bash.exe": bashVersion, "D:\\bin\\bash.exe": bashVersion, [pathPwsh]: pwshVersion },
		{ Path: "D:\\bin;D:\\Windows\\System32" },
	);
	const { shell } = await sessionShell(io);
	expect(getDefaultToolNames(shell)).toEqual(["read", "powershell", "edit", "write"]);
	expect(createCodingTools(cwd, undefined, shell)[1]).toMatchObject({ promptSnippet: "Execute PowerShell commands" });
	expect(checked).toEqual([standardGitBash, git, "D:\\Windows\\System32\\git.exe"]);
	expect(launches).toEqual([]);
});

test("offers only Bash when Git Bash resolves and neither PowerShell edition is available", async () => {
	const { io } = windowsDiscovery({ [standardGitBash]: bashVersion });
	const { shell } = await sessionShell(io);
	expect(getDefaultToolNames(shell)).toEqual(["read", "bash", "edit", "write"]);
});

test.each([
	{ settings: { shell: "bash" }, dialect: "bash", tool: "bash" },
	{ settings: { shell: "powershell" }, dialect: "powershell", tool: "powershell" },
	{ settings: { shellPath: pathPwsh }, dialect: "pwsh", tool: "powershell" },
] as const)(
	"keeps one shell tool and skips automatic discovery with explicit $settings",
	async ({ settings, dialect, tool }) => {
		const { io, checked } = windowsDiscovery({ [standardGitBash]: bashVersion, [pathPwsh]: pwshVersion });
		const { shell, hookShell } = await sessionShell(io, settings);
		expect(shell.dialect).toBe(dialect);
		expect(hookShell).toBe(shell);
		expect(getDefaultToolNames(shell)).toEqual(["read", tool, "edit", "write"]);
		expect(checked).toEqual([]);
	},
);

test("keeps non-Windows sessions on Bash without checking for Git Bash", async () => {
	const { io, checked } = windowsDiscovery({ [standardGitBash]: bashVersion, [pathPwsh]: pwshVersion });
	const { shell, hookShell } = await sessionShell(io, {}, "darwin");
	expect(hookShell).toBe(shell);
	expect(getDefaultToolNames(shell)).toEqual(["read", "bash", "edit", "write"]);
	expect(checked).toEqual([]);
});

test("probes Windows PATH PowerShell first and shares the probe for the session", async () => {
	const { checked, io, launches } = windowsDiscovery({
		[pathPwsh]: "notagent-lite-Core:7.6\n",
		[standardPwsh]: "notagent-lite-Core:7.5\n",
		[system51]: "notagent-lite-Desktop:5.1\n",
	});
	const resolveShell = createShellResolver({}, "win32", io);
	const first = resolveShell();
	expect(resolveShell()).toBe(first);
	expect(await first).toMatchObject({ dialect: "pwsh", version: "7.6", executable: pathPwsh });
	expect(checked).toEqual([pathPwsh]);
	expect(launches[0]?.args.slice(0, 6)).toEqual([
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		"-OutputFormat",
		"Text",
		"-Command",
	]);
});

test("tries standard PowerShell 7 after rejecting a PATH entry with the wrong version", async () => {
	const { checked, io } = windowsDiscovery({
		[pathPwsh]: "notagent-lite-Core:6.2\n",
		[standardPwsh]: "notagent-lite-Core:7.6\n",
		[system51]: "notagent-lite-Desktop:5.1\n",
	});
	expect(await resolveShellBackend({}, "win32", io)).toMatchObject({ dialect: "pwsh", executable: standardPwsh });
	expect(checked).toEqual([pathPwsh, standardPwsh]);
});

test("falls back to Windows PowerShell through Sysnative from a 32-bit process", async () => {
	const native = system51.replace("System32", "Sysnative");
	const { checked, io } = windowsDiscovery(
		{ [native]: "notagent-lite-Desktop:5.1\n", [system51]: "notagent-lite-Desktop:5.1\n" },
		{ PROCESSOR_ARCHITEW6432: "AMD64" },
		"ia32",
	);
	expect(await resolveShellBackend({}, "win32", io)).toMatchObject({
		dialect: "powershell",
		version: "5.1",
		executable: native,
	});
	expect(checked).toEqual([pathPwsh, standardPwsh, native]);
});

test("uses System32 directly for a native Windows process and never searches Bash by default", async () => {
	const { checked, io } = windowsDiscovery({ [system51]: "notagent-lite-Desktop:5.1\n" });
	expect(await resolveShellBackend({}, "win32", io)).toMatchObject({ dialect: "powershell", executable: system51 });
	expect(checked).toEqual([pathPwsh, standardPwsh, system51]);
	const onlyBash = windowsDiscovery({ "D:\\bin\\bash.exe": "notagent-lite-shell:5.2\n" });
	await expect(resolveShellBackend({}, "win32", onlyBash.io)).rejects.toThrow("Could not resolve shell PowerShell");
	expect(onlyBash.checked).not.toContain("D:\\bin\\bash.exe");
});

test("honors an explicit path and does not fall through to a different executable", async () => {
	const custom = "D:\\Shells\\custom.exe";
	const { checked, io } = windowsDiscovery({
		[custom]: "notagent-lite-Core:7.6\n",
		[pathPwsh]: "notagent-lite-Core:7.5\n",
	});
	expect(await resolveShellBackend({ shell: "pwsh", shellPath: custom }, "win32", io)).toMatchObject({
		dialect: "pwsh",
		executable: custom,
		version: "7.6",
	});
	await expect(resolveShellBackend({ shellPath: "D:\\missing.exe" }, "win32", io)).rejects.toThrow("D:\\missing.exe");
	expect(checked).toEqual([custom, "D:\\missing.exe"]);
});

test("discovers the Git for Windows installation on PATH for explicit Bash", async () => {
	const git = "D:\\bin\\git.exe";
	const gitBash = "E:\\Tools\\Git\\bin\\bash.exe";
	const { io, launches } = windowsDiscovery({
		[git]: "E:/Tools/Git/usr/bin/sh.exe\n",
		[gitBash]: "notagent-lite-shell:5.2.15\n",
		[pathPwsh]: "notagent-lite-Core:7.6\n",
	});
	expect(await resolveShellBackend({ shell: "bash" }, "win32", io)).toMatchObject({
		dialect: "bash",
		executable: gitBash,
		version: "5.2",
	});
	expect(launches).toEqual([
		{ file: git, args: ["var", "GIT_SHELL_PATH"] },
		{ file: gitBash, args: ["-c", expect.stringContaining("BASH_VERSION")] },
	]);
});

test("probes and runs the legacy WSL Bash launcher with the script on stdin", async () => {
	const executable = win32.join("D:\\Windows", "System32", "bash.exe");
	const { io, launches } = windowsDiscovery({ [executable]: "notagent-lite-shell:5.2.9\n" });
	const backend = await resolveShellBackend({ shellPath: executable }, "win32", io);
	const child = backend.run("printf ok", { cwd: io.cwd });
	await captureOwned(child, 100);
	expect(launches).toEqual([
		{ file: executable, args: ["-s"] },
		{ file: executable, args: ["-s"] },
	]);
});

posixOnly("substitutes /bin/bash for the injected WSL launcher").test(
	"delivers exact caller input while the legacy WSL script itself uses stdin",
	async () => {
		const launcher = "D:\\Windows\\System32\\bash.exe";
		const io: ShellDiscovery = {
			cwd,
			arch: process.arch,
			env: { SystemRoot: "D:\\Windows" },
			access: async () => {},
			spawn(file, args, options) {
				expect(file).toBe(launcher);
				return spawn("/bin/bash", args, options);
			},
		};
		const backend = await resolveShellBackend({ shellPath: launcher }, "win32", io);
		const stdin = "quoted 'é' input\nsecond line\n";
		const result = await captureOwned(backend.run("cat; exit 12", { cwd, stdin }), 200);
		expect(result).toMatchObject({ stdout: stdin, stderr: "", outcome: { kind: "exited", code: 12 } });
		const closed = await captureOwned(backend.run("if read -r line; then exit 1; fi\nprintf closed", { cwd }), 200);
		expect(closed).toMatchObject({ stdout: "closed", outcome: { kind: "exited", code: 0 } });
	},
);

posixOnly("substitutes /bin/bash for Git Bash").test(
	"passes a Windows Git Bash command in the environment, whole, and keeps it from child processes",
	async () => {
		const launches: { args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
		const io: ShellDiscovery = {
			cwd,
			arch: process.arch,
			env: { SystemRoot: "D:\\Windows", PATH: process.env.PATH },
			access: async () => {},
			spawn(file, args, options) {
				expect(file).toBe(standardGitBash);
				launches.push({ args, env: options.env });
				return spawn("/bin/bash", args, options);
			},
		};
		const backend = await resolveShellBackend({ shellPath: standardGitBash }, "win32", io);
		const env = { PATH: process.env.PATH };
		// Over the 8,186 characters Git Bash keeps of a quoted argument.
		const long = `printf 'START\\n'; # ${"a".repeat(8300)}\nprintf 'DONE\\n'`;
		expect(await captureOwned(backend.run(long, { cwd, env }), 200)).toMatchObject({
			stdout: "START\nDONE\n",
			outcome: { kind: "exited", code: 0 },
		});
		expect(launches.at(-1)?.args).toEqual(["-c", expect.stringContaining("eval --")]);
		expect(launches.at(-1)?.env?.[WINDOWS_BASH_COMMAND_VAR]).toBe(long);
		// Git Bash splits an unquoted argument at newlines, so `true\nfalse` exited 0.
		expect(await captureOwned(backend.run("true\nfalse", { cwd, env }), 200)).toMatchObject({
			outcome: { kind: "exited", code: 1 },
		});
		const inherited = await captureOwned(
			backend.run(`printf '%s|' "$LINENO"; bash -c 'printf "%s" "\${${WINDOWS_BASH_COMMAND_VAR}-unset}"'`, {
				cwd,
				env,
			}),
			200,
		);
		const lineNumber = spawnSync("/bin/bash", ["-c", 'printf "%s" "$LINENO"'], { encoding: "utf8" }).stdout;
		expect(inherited).toMatchObject({ stdout: `${lineNumber}|unset`, outcome: { kind: "exited", code: 0 } });
		expect(await captureOwned(backend.run("-x() { printf dash; }; -x", { cwd, env }), 200)).toMatchObject({
			stdout: "dash",
		});
	},
);

posixOnly("uses POSIX shell syntax, cat, and pwd -P").suite("Local POSIX shell", () => {
	test("runs in the requested directory, accepts stdin and applies the prefix without a startup file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "nal-bash-test-"));
		const startup = join(directory, "startup");
		try {
			await writeFile(startup, "echo unwanted >&2");
			const backend = await resolveShellBackend({ shellCommandPrefix: "export GREETING=hello" });
			expect(backend.version).toMatch(/^\d+\.\d+$/);
			const result = await captureOwned(
				backend.run('printf "%s " "$GREETING"; cat; pwd -P', {
					cwd: directory,
					stdin: "世界\n",
					env: { ...process.env, BASH_ENV: startup },
				}),
				1024,
			);
			expect(result).toMatchObject({ stderr: "", outcome: { kind: "exited", code: 0 } });
			expect(result.stdout).toMatch(/^hello 世界\n.*nal-bash-test-/);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

test("An executable that prints a version but is not a shell is rejected during discovery", async () => {
	await expect(resolveShellBackend({ shellPath: process.execPath })).rejects.toThrow("Could not resolve shell");
});
