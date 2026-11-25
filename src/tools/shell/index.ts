import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
	execFileCaptured,
	type OwnedProcess,
	type ProcessHost,
	type SpawnOwnedOptions,
	spawnOwned,
} from "../../process/index.ts";
import { processHost } from "../../process/terminate.ts";
import { powerShellArgs, runPowerShell } from "./powershell.ts";

export type ShellDialect = "bash" | "pwsh" | "powershell";
export type ShellRunOptions = SpawnOwnedOptions;

export interface ShellSettings {
	shell?: string;
	shellPath?: string;
	shellCommandPrefix?: string;
}

export interface ShellBackend {
	readonly dialect: ShellDialect;
	readonly executable: string;
	readonly version: string;
	run(script: string, options: ShellRunOptions): OwnedProcess;
}

export interface ShellDiscovery extends Omit<ProcessHost, "platform"> {
	access: typeof access;
	arch: NodeJS.Architecture;
	cwd: string;
}

const defaultDiscovery: ShellDiscovery = { ...processHost, access, arch: process.arch, cwd: process.cwd() };
const probes = new WeakMap<ShellSettings, WeakMap<ShellDiscovery, Map<NodeJS.Platform, Promise<ShellBackend>>>>();

function envValue(env: NodeJS.ProcessEnv, name: string) {
	return Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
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
	return {
		dialect,
		executable,
		version,
		run(command, options) {
			const script = prefix ? `${prefix}\n${command}` : command;
			if (dialect !== "bash") return runPowerShell(executable, script, options, host);
			const env = { ...(options.env ?? host.env) };
			delete env.BASH_ENV;
			delete env.ENV;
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

async function discover(settings: ShellSettings, platform: NodeJS.Platform, io: ShellDiscovery): Promise<ShellBackend> {
	const host = { ...io, platform };
	const windows = platform === "win32";
	const path = windows ? win32 : posix;
	const search = (name: string) =>
		(windows ? envValue(io.env, "PATH") : (io.env.PATH ?? "/usr/bin:/bin"))
			?.split(path.delimiter)
			.map((directory) => directory.replace(/^"(.*)"$/, "$1"))
			.filter((directory) => path.isAbsolute(directory))
			.map((directory) => path.join(directory, name)) ?? [];
	const probeEnv = { ...io.env };
	delete probeEnv.BASH_ENV;
	delete probeEnv.ENV;
	const errors: string[] = [];
	const tried = new Set<string>();

	const capture = (command: string, args: string[], stdin?: string) =>
		execFileCaptured(
			command,
			args,
			{
				cwd: io.cwd,
				env: io.env,
				stdin,
				timeoutMs: 5000,
				maxBytes: 16 * 1024,
			},
			host,
		);

	async function probe(executable: string, dialect: ShellDialect, allowUnknown = false) {
		const key = windows ? executable.toLowerCase() : executable;
		if (tried.has(key)) return;
		tried.add(key);
		try {
			await io.access(executable, windows ? constants.F_OK : constants.X_OK);
			const wsl = windows && dialect === "bash" && isLegacyWsl(executable, io.env);
			const result =
				dialect !== "bash"
					? await capture(
							executable,
							powerShellArgs(
								'[Console]::WriteLine(("{0}.{1}" -f $PSVersionTable.PSVersion.Major, $PSVersionTable.PSVersion.Minor))',
							),
						)
					: wsl
						? await capture(executable, ["-s"], 'printf "%s\\n" "$BASH_VERSION"\n')
						: await capture(executable, ["--version"]);
			const match = /\b(\d+)\.(\d+)\b/.exec(result.stdout);
			if (
				result.outcome.kind === "exited" &&
				result.outcome.code === 0 &&
				match &&
				(dialect !== "pwsh" || Number(match[1]) >= 7) &&
				(dialect !== "powershell" || match[0] === "5.1")
			) {
				return createBackend(dialect, executable, match[0], settings.shellCommandPrefix, host);
			}
			if (allowUnknown) {
				const fallback = await capture(executable, ["-c", `printf "%s\\n" "\${BASH_VERSION:-\${KSH_VERSION:-}}"`]);
				if (fallback.outcome.kind === "exited" && fallback.outcome.code === 0) {
					const version = /\b\d+\.\d+\b/.exec(fallback.stdout)?.[0] ?? "unknown";
					return createBackend(dialect, executable, version, settings.shellCommandPrefix, host);
				}
			}
			errors.push(
				`${executable}: ${result.outcome.kind === "spawn-error" ? result.outcome.error.message : result.stderr.trim() || "could not verify shell version"}`,
			);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))) {
				errors.push(`${executable}: ${String(error)}`);
			}
		}
	}

	async function first(candidates: string[], dialect: ShellDialect, allowUnknown?: boolean) {
		for (const candidate of candidates) {
			const backend = await probe(candidate, dialect, allowUnknown);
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
		backend = await first(candidates, dialect, dialect === "bash");
	} else if (selectedDialect === "bash" || (!selectedDialect && !windows)) {
		if (windows) {
			backend = await first(
				programDirs.map((dir) => path.join(dir, "Git", "bin", "bash.exe")),
				"bash",
			);
			if (!backend) {
				const gitPaths = search("git.exe");
				for (const git of gitPaths) {
					const result = await capture(git, ["var", "GIT_SHELL_PATH"]);
					const gitShell = win32.normalize(result.stdout.trim());
					if (
						result.outcome.kind !== "exited" ||
						result.outcome.code !== 0 ||
						!win32.isAbsolute(gitShell) ||
						!/\\usr\\bin\\sh\.exe$/i.test(gitShell)
					)
						continue;
					backend = await probe(win32.resolve(win32.dirname(gitShell), "..", "..", "bin", "bash.exe"), "bash");
					if (backend) break;
				}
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

/** Pass the same settings object for each lookup within a session. Concurrent lookups share the probe. */
export function resolveShellBackend(
	settings: ShellSettings,
	platform: NodeJS.Platform = process.platform,
	io: ShellDiscovery = defaultDiscovery,
): Promise<ShellBackend> {
	let byHost = probes.get(settings);
	if (!byHost) {
		byHost = new WeakMap();
		probes.set(settings, byHost);
	}
	let byPlatform = byHost.get(io);
	if (!byPlatform) {
		byPlatform = new Map();
		byHost.set(io, byPlatform);
	}
	let pending = byPlatform.get(platform);
	if (!pending) {
		pending = discover({ ...settings }, platform, io);
		byPlatform.set(platform, pending);
	}
	return pending;
}
