import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
	execFileCaptured,
	finishedProcess,
	type OwnedProcess,
	type ProcessHost,
	processHost,
	type SpawnOwnedOptions,
	spawnOwned,
} from "./index.ts";
import { powerShellArgs, runPowerShell } from "./powershell.ts";

export type ShellDialect = "bash" | "pwsh" | "powershell";
export type ShellRunOptions = SpawnOwnedOptions;

export interface ShellSettings {
	shell?: string;
	shellPath?: string;
	shellCommandPrefix?: string;
}

export interface ShellRunner {
	readonly dialect: ShellDialect;
	readonly executable?: string;
	readonly version?: string;
	run(script: string, options: ShellRunOptions): OwnedProcess | Promise<OwnedProcess>;
}

export interface ShellBackend extends ShellRunner {
	readonly executable: string;
	readonly version: string;
	run(script: string, options: ShellRunOptions): OwnedProcess;
}

export type ShellResolver = () => Promise<ShellBackend>;

export interface ShellDiscovery extends Omit<ProcessHost, "platform"> {
	access: typeof access;
	arch: NodeJS.Architecture;
	cwd: string;
}

function defaultDiscovery(): ShellDiscovery {
	return { ...processHost, access, arch: process.arch, cwd: process.cwd() };
}

function shellEnv(source: NodeJS.ProcessEnv, windows: boolean) {
	const env = { ...source };
	for (const key of Object.keys(env)) {
		const name = windows ? key.toUpperCase() : key;
		if (name === "BASH_ENV" || name === "ENV" || name === "BASH_VERSION") delete env[key];
	}
	return env;
}

function envValue(env: NodeJS.ProcessEnv, name: string) {
	return Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

/**
 * Carries the command to a Windows bash. Git Bash, MSYS2 and Cygwin parse their command line with the Cygwin
 * runtime, which cuts a quoted argument after 8,186 characters and splits an unquoted one at newlines, so
 * `bash -c <command>` can run only part of a command and still exit 0. An environment variable arrives whole.
 */
export const WINDOWS_BASH_COMMAND_VAR = "NOTAGENT_LITE_BASH_COMMAND";

/**
 * The `-c` script that runs the command from {@link WINDOWS_BASH_COMMAND_VAR}. It fails when the variable is
 * missing and unsets it before the command runs, so children do not inherit it. The `unset` shares the
 * command's first line, so `$LINENO` matches `bash -c`; `--` keeps a command that starts with `-` from being
 * read as an option of `eval`.
 */
const WINDOWS_BASH_RUNNER = `: "\${${WINDOWS_BASH_COMMAND_VAR}?notagent-lite: the command was not passed in ${WINDOWS_BASH_COMMAND_VAR}}"; eval -- "unset ${WINDOWS_BASH_COMMAND_VAR}; $${WINDOWS_BASH_COMMAND_VAR}"`;

/** A launcher under WindowsApps (the `bash.exe` alias and its package folders) starts WSL, which gets no Windows environment. */
function isWindowsAppsLauncher(executable: string): boolean {
	return win32.normalize(executable).toLowerCase().split("\\").includes("windowsapps");
}

function isLegacyWsl(executable: string, env: NodeJS.ProcessEnv): boolean {
	const root = envValue(env, "SystemRoot") || "C:\\Windows";
	const path = win32.normalize(executable).toLowerCase();
	return ["System32", "Sysnative"].some((dir) => path === win32.join(root, dir, "bash.exe").toLowerCase());
}

function createBackend(
	dialect: ShellDialect,
	executable: string,
	version: string,
	prefix: string | undefined,
	host: ProcessHost,
): ShellBackend {
	const wsl = host.platform === "win32" && isLegacyWsl(executable, host.env);
	const commandInEnv = host.platform === "win32" && !wsl && !isWindowsAppsLauncher(executable);
	return {
		dialect,
		executable,
		version,
		run(command, options) {
			const script = prefix ? `${prefix}\n${command}` : command;
			if (dialect !== "bash") return runPowerShell(executable, script, options, host);
			const env = shellEnv(options.env ?? host.env, host.platform === "win32");
			if (commandInEnv) {
				const withCommand = { ...env, [WINDOWS_BASH_COMMAND_VAR]: script };
				return spawnOwned(executable, ["-c", WINDOWS_BASH_RUNNER], { ...options, env: withCommand }, host);
			}
			if (!wsl) return spawnOwned(executable, ["-c", script], { ...options, env }, host);

			// The legacy WSL launcher takes the script over stdin, so route optional caller input within it.
			const stdin =
				options.stdin === undefined
					? `{\n:\n${script}\n\n} </dev/null\n`
					: `printf '%s' '${options.stdin.replaceAll("'", "'\\''")}' | (\n:\n${script}\n\n)\n`;
			return spawnOwned(executable, ["-s"], { ...options, env, stdin }, host);
		},
	};
}

function shellDialect(executable: string): ShellDialect {
	const name = win32
		.basename(executable)
		.toLowerCase()
		.replace(/\.exe$/, "");
	if (name === "pwsh" || name === "powershell") return name;
	return "bash";
}

function discover(settings: ShellSettings, platform: NodeJS.Platform, io: ShellDiscovery): Promise<ShellBackend>;
function discover(
	settings: ShellSettings,
	platform: "win32",
	io: ShellDiscovery,
	gitBashOnly: true,
): Promise<string | undefined>;
async function discover(settings: ShellSettings, platform: NodeJS.Platform, io: ShellDiscovery, gitBashOnly = false) {
	const host = { ...io, platform };
	const windows = platform === "win32";
	const path = windows ? win32 : posix;
	const search = (name: string) =>
		(windows ? envValue(io.env, "PATH") : (io.env.PATH ?? "/usr/bin:/bin"))
			?.split(path.delimiter)
			.map((directory) => directory.replace(/^"(.*)"$/, "$1"))
			.filter((directory) => path.isAbsolute(directory))
			.map((directory) => path.join(directory, name)) ?? [];
	const probeEnv = shellEnv(io.env, windows);
	const errors: string[] = [];
	const tried = new Set<string>();

	const capture = (command: string, args: string[], stdin?: string) =>
		execFileCaptured(
			command,
			args,
			{
				cwd: io.cwd,
				env: probeEnv,
				stdin,
				timeoutMs: 5000,
				maxBytes: 16 * 1024,
			},
			host,
		);

	async function probe(executable: string, dialect: ShellDialect, allowSh = false) {
		const key = windows ? executable.toLowerCase() : executable;
		if (tried.has(key)) return;
		tried.add(key);
		try {
			await io.access(executable, windows ? constants.F_OK : constants.X_OK);
			const wsl = windows && dialect === "bash" && isLegacyWsl(executable, io.env);
			const script = 'printf "notagent-lite-%s:%s\\n" shell "$BASH_VERSION"';
			const result =
				dialect !== "bash"
					? await capture(
							executable,
							powerShellArgs(
								"[Console]::WriteLine(('notagent-lite-{0}:{1}.{2}' -f $PSVersionTable.PSEdition, $PSVersionTable.PSVersion.Major, $PSVersionTable.PSVersion.Minor))",
							),
						)
					: wsl
						? await capture(executable, ["-s"], `${script}\n`)
						: await capture(executable, ["-c", script]);
			if (result.outcome.kind === "exited" && result.outcome.code === 0 && result.outcome.drained) {
				const identity = result.stdout.trim();
				const edition = dialect === "bash" ? "shell" : dialect === "pwsh" ? "Core" : "Desktop";
				const match = new RegExp(`^notagent-lite-${edition}:(\\d+)\\.(\\d+)(?:[.(-].*)?$`).exec(identity);
				if (
					match &&
					(dialect !== "pwsh" || Number(match[1]) >= 7) &&
					(dialect !== "powershell" || (match[1] === "5" && match[2] === "1"))
				) {
					return createBackend(dialect, executable, `${match[1]}.${match[2]}`, settings.shellCommandPrefix, host);
				}
				if (allowSh && identity === "notagent-lite-shell:") {
					return createBackend(dialect, executable, "unknown", settings.shellCommandPrefix, host);
				}
			}
			errors.push(
				`${executable}: ${result.outcome.kind === "spawn-error" ? result.outcome.error.message : result.stderr.trim() || "could not verify shell identity"}`,
			);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))) {
				errors.push(`${executable}: ${String(error)}`);
			}
		}
	}

	async function first(candidates: string[], dialect: ShellDialect, allowSh?: boolean) {
		for (const candidate of candidates) {
			const backend = await probe(candidate, dialect, allowSh);
			if (backend) return backend;
		}
	}

	const programDirs = windows
		? [
				envValue(io.env, "ProgramW6432"),
				envValue(io.env, "ProgramFiles"),
				envValue(io.env, "ProgramFiles(x86)"),
			].filter((dir): dir is string => Boolean(dir && win32.isAbsolute(dir)))
		: [];
	const root = envValue(io.env, "SystemRoot") || "C:\\Windows";
	const isWow64 = io.arch === "ia32" && Boolean(envValue(io.env, "PROCESSOR_ARCHITEW6432"));
	const systemDirs = isWow64 ? ["Sysnative", "System32"] : ["System32"];

	async function accessible(executable: string) {
		try {
			await io.access(executable, constants.F_OK);
			return true;
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(error.code))
			)
				return false;
			throw error;
		}
	}

	async function* gitBashCandidates() {
		for (const dir of new Set(programDirs)) yield win32.join(dir, "Git", "bin", "bash.exe");
		for (const git of search("git.exe")) {
			if (gitBashOnly && !(await accessible(git))) continue;
			const result = await capture(git, ["var", "GIT_SHELL_PATH"]);
			const gitShell = win32.normalize(result.stdout.trim());
			if (
				result.outcome.kind !== "exited" ||
				result.outcome.code !== 0 ||
				!win32.isAbsolute(gitShell) ||
				!/\\usr\\bin\\sh\.exe$/i.test(gitShell)
			)
				continue;
			yield win32.resolve(win32.dirname(gitShell), "..", "..", "bin", "bash.exe");
		}
	}

	if (gitBashOnly) {
		for await (const candidate of gitBashCandidates()) {
			if (!isLegacyWsl(candidate, io.env) && (await accessible(candidate))) return candidate;
		}
		return;
	}

	const selected = settings.shell;
	const selectedDialect =
		selected === "bash" || selected === "pwsh" || selected === "powershell" ? selected : undefined;
	const explicit = settings.shellPath ?? (selectedDialect ? undefined : selected);
	let backend: ShellBackend | undefined;
	if (explicit) {
		const expanded = /^~(?:[/\\]|$)/.test(explicit) ? path.join(homedir(), explicit.slice(1)) : explicit;
		const hasDirectory = path.dirname(expanded) !== "." || /^[.][/\\]/.test(expanded);
		const names = windows && !path.extname(expanded) ? [`${expanded}.exe`, expanded] : [expanded];
		const candidates = names.flatMap((name) => {
			if (path.isAbsolute(name)) return [name];
			return hasDirectory ? [path.resolve(io.cwd, name)] : search(name);
		});
		const dialect = selectedDialect ?? shellDialect(expanded);
		backend = await first(candidates, dialect, dialect === "bash" && /(?:^|[/\\])sh(?:\.exe)?$/i.test(expanded));
	} else if (selectedDialect === "bash" || (!selectedDialect && !windows)) {
		if (windows) {
			for await (const candidate of gitBashCandidates()) {
				backend = await probe(candidate, "bash");
				if (backend) break;
			}
			backend ??= await first(search("bash.exe"), "bash");
		} else {
			backend =
				(await first(["/bin/bash", ...search("bash")], "bash")) ??
				(await first([...search("sh"), "/bin/sh"], "bash", true));
		}
	} else {
		if (selectedDialect !== "powershell") {
			backend = await first(
				windows
					? [...search("pwsh.exe"), ...programDirs.map((dir) => win32.join(dir, "PowerShell", "7", "pwsh.exe"))]
					: search("pwsh"),
				"pwsh",
			);
		}
		if (!backend && windows && selectedDialect !== "pwsh") {
			backend = await first(
				[
					...systemDirs.map((dir) => path.join(root, dir, "WindowsPowerShell", "v1.0", "powershell.exe")),
					...search("powershell.exe"),
				],
				"powershell",
			);
		}
	}
	if (backend) return backend;
	const wanted = explicit ?? selected ?? (windows ? "PowerShell" : "bash or sh");
	throw new Error(`Could not resolve shell ${wanted}${errors.length ? `:\n${errors.join("\n")}` : ""}`);
}

/** Session startup only considers Git for Windows, never a Bash launcher found on PATH. */
export function findGitBash(io: ShellDiscovery) {
	return discover({}, "win32", io, true);
}

export function resolveShellBackend(
	settings: ShellSettings,
	platform: NodeJS.Platform = process.platform,
	io: ShellDiscovery = defaultDiscovery(),
): Promise<ShellBackend> {
	return discover({ ...settings }, platform, io);
}

/** Own one discovery result for the lifetime of a session or shell adapter. */
export function createShellResolver(
	settings: ShellSettings,
	platform?: NodeJS.Platform,
	io?: ShellDiscovery,
): ShellResolver {
	const selection = { ...settings };
	let pending: Promise<ShellBackend> | undefined;
	return () => (pending ??= resolveShellBackend(selection, platform, io));
}

/** Expose the configured dialect before probing the executable. */
export function deferShellBackend(
	resolveBackend: ShellResolver,
	settings: ShellSettings,
	platform = process.platform,
): ShellRunner {
	const dialect =
		settings.shell === "bash" || settings.shell === "pwsh" || settings.shell === "powershell"
			? settings.shell
			: settings.shellPath || settings.shell
				? shellDialect(settings.shellPath ?? settings.shell ?? "")
				: platform === "win32"
					? "pwsh"
					: "bash";
	return {
		dialect,
		async run(script, options) {
			const { signal } = options;
			if (!signal) return (await resolveBackend()).run(script, options);
			if (signal.aborted) return finishedProcess({ kind: "aborted" });

			const cancelled = Promise.withResolvers<undefined>();
			const listener = addAbortListener(signal, () => cancelled.resolve(undefined));
			try {
				const backend = await Promise.race([resolveBackend(), cancelled.promise]);
				return backend && !signal.aborted ? backend.run(script, options) : finishedProcess({ kind: "aborted" });
			} finally {
				listener[Symbol.dispose]();
			}
		},
	};
}
