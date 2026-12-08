import { type ChildProcess, execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { openSync, readFileSync, WriteStream } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join, win32 } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { openModeOutput } from "../../src/cli/entry.ts";
import { TrustStore } from "../../src/config/index.ts";
import * as interactive from "../../src/modes/index.ts";
import {
	bindShutdownSignals,
	processHost,
	requestChildShutdown,
	type SpawnProcess,
	shellLiteral,
	watchSignals,
} from "../../src/process/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { DARK_THEME } from "../../src/ui/index.ts";
import { posixOnly } from "../platform.ts";
import { capture, fixture, piped } from "./fixture.ts";

it("quotes resume paths literally for PowerShell and POSIX shells", () => {
	expect(shellLiteral("C:\\Users\\O'Neil\\$project\\chat.jsonl", "win32")).toBe(
		"'C:\\Users\\O''Neil\\$project\\chat.jsonl'",
	);
	expect(shellLiteral("/tmp/O'Neil/$project/chat.jsonl", "darwin")).toBe("'/tmp/O'\\''Neil/$project/chat.jsonl'");
});

it("handles native Windows console signals in an IPC worker and retains IPC and EOF shutdown", () => {
	const worker = new EventEmitter();
	const host = new EventEmitter();
	const kill = vi.fn();
	const end = vi.fn();
	const child = {
		connected: true,
		kill,
		stdin: { end },
		send: vi.fn((message: unknown) => worker.emit("message", message)),
	};
	const shutdown = vi.fn();
	const closeWorker = bindShutdownSignals(worker, shutdown, "win32", true);
	const closeHost = bindShutdownSignals(host, (signal) => requestChildShutdown(child, signal, "win32"), "win32");
	worker.emit("SIGINT");
	expect(shutdown).toHaveBeenCalledWith("SIGINT", 130);
	host.emit("SIGBREAK");
	expect(shutdown).toHaveBeenCalledWith("SIGBREAK", 149);
	expect(kill).not.toHaveBeenCalled();
	child.connected = false;
	host.emit("SIGINT");
	expect(end).toHaveBeenCalledOnce();
	closeWorker();
	closeHost();
	expect(worker.listenerCount("message")).toBe(0);
	expect(worker.listenerCount("SIGINT")).toBe(0);
	expect(host.listenerCount("SIGBREAK")).toBe(0);
});

it("passes hook declarations and diagnostics and reloads trust-gated resources for the interactive host", async () => {
	const { cwd, agentDir, baseArgs, run } = await fixture();
	const projectDir = join(cwd, ".notagent-lite");
	const explicitTheme = join(cwd, "explicit.json");
	await Promise.all([mkdir(agentDir), mkdir(projectDir)]);
	await mkdir(join(agentDir, "themes"));
	await Promise.all([
		writeFile(explicitTheme, JSON.stringify({ ...DARK_THEME, name: "explicit" })),
		writeFile(join(agentDir, "themes", "auto.json"), JSON.stringify({ ...DARK_THEME, name: "discovered" })),
		writeFile(
			join(agentDir, "hooks.json"),
			JSON.stringify([{ event: "PostToolUse", command: "echo user-hook" }, { event: "invalid" }]),
		),
		writeFile(join(projectDir, "hooks.json"), JSON.stringify([{ event: "PostToolUse", command: "echo project-hook" }])),
	]);
	await new TrustStore(agentDir).setProjectTrust(cwd, false);
	const host = vi.spyOn(interactive, "runInteractiveMode").mockImplementationOnce(async (runtime, options) => {
		const diagnostics = options?.hookDiagnostics;
		expect(typeof diagnostics === "function" ? diagnostics() : diagnostics).toContainEqual(
			expect.objectContaining({ message: expect.stringContaining("unknown event") }),
		);
		expect(options?.hooks?.().map(({ command }) => command)).toEqual(["echo user-hook"]);
		expect(options?.workspaceInFooter).toBe(true);
		expect(runtime.settingsManager.getThemeSetting()).toBe("explicit");
		expect(options?.themes?.().map(({ name }) => name)).toEqual(["explicit"]);
		const trust = options?.projectTrust;
		if (!trust) throw new Error("Missing CLI trust configuration");
		expect(trust.status()).toContain("Untrusted");
		await runtime.initialize();
		await new TrustStore(agentDir).setProjectTrust(cwd, true);
		await runtime.reload();
		expect(runtime.projectTrusted).toBe(true);
		expect(options?.hooks?.().map(({ command }) => command)).toEqual(["echo user-hook", "echo project-hook"]);
		return 0;
	});
	try {
		const result = run(
			[...baseArgs, "--no-session", "--use-theme", "explicit", "--no-themes", "--theme", explicitTheme],
			{
				stdin: Object.assign(Readable.from([]), { isTTY: true }),
				stdout: Object.assign(capture().stream, { isTTY: true }),
			},
		);
		expect(await result.done, result.stderr.text()).toBe(0);
		expect(host).toHaveBeenCalledOnce();
	} finally {
		host.mockRestore();
	}
});

it("loads configuration and the RPC theme through public module entry points", async () => {
	const paths = ["src/cli/main.ts", "src/cli/initial-message.ts", "src/cli/session.ts", "src/modes/rpc/ui.ts"];
	const imports = await Promise.all(paths.map((path) => readFile(path, "utf8")));
	expect(imports[0]).toContain('from "../config/index.ts"');
	expect(imports[1]).toContain('from "../config/index.ts"');
	expect(imports[2]).toContain('from "../config/index.ts"');
	expect(imports[3]).toContain('from "../../config/index.ts"');
	expect(imports.join("\n")).not.toMatch(/from "[^"]*\/(?:config\/paths|ui\/theme\/load)\.ts"/);
});

it("honors the first Windows worker interrupt across console, IPC and disconnect", () => {
	const worker = new EventEmitter();
	const controller = new AbortController();
	const interrupt = vi.fn();
	const watching = watchSignals(worker, controller, interrupt, "win32", true);
	worker.emit("SIGINT");
	worker.emit("message", { type: "notagent-lite:shutdown", signal: "SIGINT" });
	worker.emit("disconnect");
	expect(watching.exitCode).toBe(130);
	expect(controller.signal.aborted).toBe(true);
	expect(interrupt).toHaveBeenCalledOnce();
	watching.close();
});

it("uses console output for the Windows worker's terminal and preserves UTF-8 bytes on redirection", async () => {
	const { cwd } = await fixture();
	const terminal = capture();
	const openConsole = vi.fn(() => terminal.stream);
	const isConsole = vi.fn(() => true);
	const options = { platform: "win32" as const, isConsole, openConsole };
	expect(openModeOutput(3, options)).toBe(terminal.stream);
	expect(isConsole).toHaveBeenCalledWith(3);
	expect(openConsole).toHaveBeenCalledWith(3);

	isConsole.mockReturnValue(false);
	const path = join(cwd, "output");
	const redirected = await open(path, "w");
	const frame = '{"text":"ä€✓😀"}\n';
	try {
		const stream = openModeOutput(redirected.fd, options);
		expect(stream).toBeInstanceOf(WriteStream);
		await new Promise<void>((resolve, reject) => {
			stream.write(frame, "utf8", (error) => (error ? reject(error) : resolve()));
		});
		expect(openConsole).toHaveBeenCalledOnce();
	} finally {
		await redirected.close();
	}
	expect(await readFile(path)).toEqual(Buffer.from(frame, "utf8"));
});

posixOnly("requires the POSIX mkfifo command").test(
	"uses a write-only socket stream for a FIFO descriptor",
	async () => {
		const { cwd } = await fixture();
		const path = join(cwd, "output.fifo");
		await promisify(execFile)("mkfifo", [path]);
		const output = openModeOutput(openSync(path, "r+"));
		try {
			expect(output).toBeInstanceOf(Socket);
			expect(output).toMatchObject({ readable: false, writable: true });
		} finally {
			const closed = once(output, "close");
			output.destroy();
			await closed;
		}
	},
);

it("answers without probing PowerShell when Git Bash is absent and no tools or hooks need a shell", async () => {
	const { baseArgs, run } = await fixture([fauxAssistantMessage("hello")]);
	const access = vi.fn(async () => {
		throw Object.assign(new Error("blocked by policy"), { code: "EACCES" });
	});
	const target = win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0");
	const result = run([...baseArgs, "--print", "--no-tools", "--no-session", "prompt"], {
		platform: "win32",
		shellDiscovery: {
			arch: "x64",
			cwd: "D:\\workspace",
			env: { Path: target, SystemRoot: "D:\\Windows" },
			access,
			spawn: processHost.spawn,
		},
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(result.stdout.text()).toContain("hello");
	expect(access).toHaveBeenCalledExactlyOnceWith(win32.join(target, "git.exe"), 0);
});

it.each([
	{ settings: {}, flags: ["--tools", "powershell"], names: ["powershell"] },
	{ settings: { defaultTools: ["bash"] }, flags: [], names: ["bash"] },
	{ settings: { shellPath: "D:\\bin\\pwsh.exe" }, flags: [], names: ["read", "powershell", "edit", "write"] },
])("honors Windows shell and tool selections in $settings with $flags", async ({ settings, flags, names }) => {
	const { baseArgs, cwd, agentDir, run } = await fixture([
		({ messages }) => {
			expect(
				getCurrentTools(messages)
					.map(({ name }) => name)
					.slice(0, names.length),
			).toEqual(names);
			expect(getCurrentTools(messages).filter(({ name }) => name === "bash" || name === "powershell")).toHaveLength(1);
			return fauxAssistantMessage("Selection verified");
		},
	]);
	await mkdir(agentDir);
	await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
	const access = vi.fn(async () => {});
	const result = run([...baseArgs, "--offline", "--print", "--no-session", ...flags, "Check tools"], {
		platform: "win32",
		shellDiscovery: {
			arch: "x64",
			cwd,
			env: { Path: "D:\\bin", ProgramFiles: "D:\\Programs" },
			access,
			spawn(file, args, options) {
				expect(file).toBe("D:\\bin\\pwsh.exe");
				expect(args).toContain("-NonInteractive");
				return spawn(process.execPath, ["-e", "console.log('notagent-lite-Core:7.6')"], {
					...options,
					cwd,
					env: process.env,
				});
			},
		},
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(result.stdout.text()).toContain("Selection verified");
	if ("shellPath" in settings) expect(access).not.toHaveBeenCalled();
});

it("uses Git Bash for user commands and RPC, and PowerShell for hooks and secondary code mode calls", async () => {
	const { baseArgs, cwd, agentDir, run } = await fixture([
		({ messages }) => {
			expect(
				getCurrentTools(messages)
					.map(({ name }) => name)
					.slice(0, 5),
			).toEqual(["read", "bash", "powershell", "edit", "write"]);
			return fauxAssistantMessage(
				fauxToolCall("codemode", {
					code: 'await tools.bash({command: "code-bash"}); return await tools.powershell({command: "code-powershell"})',
				}),
				{ stopReason: "toolUse" },
			);
		},
		fauxAssistantMessage("Shell calls finished"),
	]);
	const bash = "D:\\Programs\\Git\\bin\\bash.exe";
	const pwsh = "D:\\bin\\pwsh.exe";
	const calls: { file: string; script: string }[] = [];
	const shellDiscovery = {
		arch: "x64" as const,
		cwd,
		env: { Path: "D:\\bin", ProgramFiles: "D:\\Programs" },
		access: async (file: unknown) => {
			if (file !== bash && file !== pwsh) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
		},
		spawn: ((file, args, options) => {
			const filePath = options.env?.NOTAGENT_LITE_POWERSHELL_SCRIPT;
			if (file === pwsh && filePath) {
				const script = readFileSync(filePath, "utf8");
				calls.push({ file, script });
				return spawn(
					process.execPath,
					["-e", "process.stdout.write(process.argv[1])", script === "hook-powershell" ? "" : script],
					{ ...options, cwd, env: process.env },
				);
			}
			// Git Bash on Windows gets the command in NOTAGENT_LITE_BASH_COMMAND; the discovery probe stays in argv.
			const script = options.env?.NOTAGENT_LITE_BASH_COMMAND ?? args[1] ?? "";
			if (file === bash && !script.includes("BASH_VERSION")) calls.push({ file, script });
			const output =
				file === pwsh ? "notagent-lite-Core:7.6" : script.includes("BASH_VERSION") ? "notagent-lite-shell:5.2" : script;
			return spawn(process.execPath, ["-e", "console.log(process.argv[1])", output], {
				...options,
				cwd,
				env: process.env,
			});
		}) satisfies SpawnProcess,
	};
	await mkdir(agentDir);
	await writeFile(join(agentDir, "hooks.json"), JSON.stringify([{ event: "PreToolUse", command: "hook-powershell" }]));
	const host = vi.spyOn(interactive, "runInteractiveMode").mockImplementationOnce(async (runtime) => {
		await runtime.initialize();
		expect(await runtime.executeUserShell("!user-bash")).toMatchObject({ output: "user-bash\n" });
		return 0;
	});
	try {
		const interactiveRun = run([...baseArgs, "--offline", "--no-session"], {
			platform: "win32",
			shellDiscovery,
			stdin: Object.assign(Readable.from([]), { isTTY: true }),
			stdout: Object.assign(capture().stream, { isTTY: true }),
		});
		expect(await interactiveRun.done, interactiveRun.stderr.text()).toBe(0);
		expect(host).toHaveBeenCalledOnce();
	} finally {
		host.mockRestore();
	}
	const input = piped();
	const rpc = run([...baseArgs, "--offline", "--mode", "rpc", "--no-session", "--tools", "+codemode"], {
		stdin: input,
		platform: "win32",
		shellDiscovery,
	});
	try {
		input.write('{"type":"bash","id":"bash","command":"rpc-bash"}\n');
		await vi.waitFor(
			() => expect(rpc.stdout.text().includes('"command":"bash","success":true'), rpc.stderr.text()).toBe(true),
			{
				timeout: 5000,
			},
		);
		input.write('{"type":"prompt","id":"prompt","message":"Call both shells"}\n');
		await vi.waitFor(() => expect(rpc.stdout.text().includes('"type":"agent_settled"'), rpc.stderr.text()).toBe(true), {
			timeout: 5000,
		});
		expect(rpc.stdout.text()).toContain("Shell calls finished");
		expect(rpc.stdout.text()).toContain("code-powershell");
		expect(calls.filter(({ file }) => file === bash).map(({ script }) => script)).toEqual([
			"user-bash",
			"rpc-bash",
			"code-bash",
		]);
		expect(calls.filter(({ file }) => file === pwsh).map(({ script }) => script)).toEqual(
			expect.arrayContaining(["hook-powershell", "code-powershell"]),
		);
	} finally {
		input.end();
		expect(await rpc.done, rpc.stderr.text()).toBe(0);
	}
}, 15_000);

it.each(["print", "json", "rpc"] as const)(
	"waits for Windows process-tree shutdown and releases the %s session lock after Ctrl+C",
	async (mode) => {
		const { baseArgs, cwd, run } = await fixture([
			fauxAssistantMessage([fauxToolCall("powershell", { command: "Start-Sleep -Seconds 60" })], {
				stopReason: "toolUse",
			}),
		]);
		const session = join(cwd, "session.jsonl");
		const initialSession = SessionManager.inMemory(cwd);
		await writeFile(session, `${JSON.stringify(initialSession.getHeader())}\n`);
		await initialSession.close();
		const executable = win32.join("D:\\bin", "pwsh.exe");
		const taskkill = win32.join("D:\\Windows", "System32", "taskkill.exe");
		const started = Promise.withResolvers<void>();
		let tool: ChildProcess | undefined;
		let treeFinished = false;
		const input = mode === "rpc" ? piped() : undefined;
		const launch: SpawnProcess = (file, args, options) => {
			if (file === taskkill) {
				const pid = String(args.at(-1));
				const helper = spawn(
					process.execPath,
					["-e", "setTimeout(() => process.kill(Number(process.argv[1])), 2200)", pid],
					options,
				);
				helper.once("exit", (code) => {
					treeFinished = code === 0;
				});
				return helper;
			}
			expect(file).toBe(executable);
			// The fake discovery environment is only for selecting the executable.
			if (!options.env?.NOTAGENT_LITE_POWERSHELL_SCRIPT) {
				return spawn(process.execPath, ["-e", "console.log('notagent-lite-Core:7.6')"], {
					...options,
					cwd,
					env: process.env,
				});
			}
			tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...options, cwd, env: process.env });
			tool.once("spawn", () => started.resolve());
			return tool;
		};
		const result = run(
			[
				...baseArgs,
				"--mode",
				mode === "print" ? "text" : mode,
				"--session",
				session,
				...(mode === "rpc" ? [] : ["prompt"]),
			],
			{
				...(input ? { stdin: input } : {}),
				platform: "win32",
				ipcOnly: true,
				shellDiscovery: {
					arch: "x64",
					cwd: "D:\\workspace",
					env: { Path: "D:\\bin", SYSTEMROOT: "D:\\Windows" },
					access: async (path) => {
						if (path !== executable) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
					},
					spawn: launch,
				},
			},
		);
		input?.write('{"type":"prompt","id":"run","message":"prompt"}\n');
		try {
			await Promise.race([
				started.promise,
				result.done.then((code) => {
					throw new Error(`Exited early with ${code}: ${result.stderr.text()}`);
				}),
			]);
			if (input) {
				const eof = once(input, "end");
				input.end();
				await eof;
			}
			result.signals.emit("SIGINT");
			expect(await result.done, result.stderr.text()).toBe(130);
			expect(treeFinished).toBe(true);
			expect(result.stderr.text()).not.toMatch(/cleanup failed|timed out cancelling/i);
			if (mode !== "print") expect(result.stdout.text()).toContain('"type":"agent_settled","aborted":true');
			const reopened = await SessionManager.open(session);
			await reopened.close();
		} finally {
			tool?.kill();
			input?.destroy();
		}
	},
	10_000,
);

it.each(["searchPreview", ""])(
	"resumes a print session with its original --experimental=%s tool declarations",
	async (selection) => {
		const { baseArgs, agentDir, run } = await fixture([
			fauxAssistantMessage("First"),
			({ messages }) => {
				const declarations = messages.filter(
					(m) => m.role === "system" && (m.toolsAdded?.length || m.toolsRemoved?.length),
				);
				expect(declarations).toHaveLength(1);
				const tools = getCurrentTools(messages);
				expect(tools.find(({ name }) => name === "grep")?.description.includes("Large default previews")).toBe(
					selection === "searchPreview",
				);
				const fold = tools.find(({ name }) => name === "context_fold");
				expect(fold).toBeDefined();
				expect(JSON.stringify(fold?.parameters)).not.toContain("pruned result id");
				return fauxAssistantMessage("Resumed");
			},
		]);
		const file = join(agentDir, "settings.json");
		const saved = '{"experimental":{"pruneOutputs":true}}\n';
		await mkdir(agentDir);
		await writeFile(file, saved);
		const args = [...baseArgs, "--offline", "--print", "--tools", "grep,context_fold"];
		const first = run([...args, `--experimental=${selection}`, "Inspect"]);
		expect(await first.done, first.stderr.text()).toBe(0);
		const second = run([...args, "-c", "Continue"]);
		expect(await second.done, second.stderr.text()).toBe(0);
		expect(second.stdout.text()).toContain("Resumed");
		expect(await readFile(file, "utf8")).toBe(saved);
	},
);

it("prints the repeat breaker's text-only reply and allows tools again on a later prompt", async () => {
	const repeated = Array.from({ length: 13 }, () => fauxAssistantMessage(fauxToolCall("read", { path: "missing" })));
	const summary = "I tried reading missing. Please provide the correct path.";
	const { baseArgs, run } = await fixture([
		...repeated,
		(context, options) => {
			expect(options?.toolChoice).toBe("none");
			expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
			return fauxAssistantMessage(summary);
		},
		(context, options) => {
			expect(context.messages.at(-1)?.role).toBe("user");
			expect(options?.toolChoice).not.toBe("none");
			return fauxAssistantMessage("Ready");
		},
	]);
	const args = [...baseArgs, "--offline", "--print"];
	const result = run([...args, "--experimental=repeatBreaker", "Inspect"]);
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(result.stdout.text().trim()).toBe(summary);
	const next = run([...args, "-c", "Again"]);
	expect(await next.done, next.stderr.text()).toBe(0);
});

it.each([fauxAssistantMessage(fauxToolCall("write", { path: "unexpected", content: "x" })), fauxAssistantMessage("")])(
	"reports a failed handoff in print mode when the provider ignores the text-only request (%#)",
	async (response) => {
		const repeated = Array.from({ length: 13 }, () => fauxAssistantMessage(fauxToolCall("read", { path: "missing" })));
		const { baseArgs, cwd, run, faux } = await fixture([...repeated, response]);
		const result = run([...baseArgs, "--offline", "--print", "--experimental=repeatBreaker", "Inspect"]);
		expect(await result.done).toBe(1);
		expect(result.stderr.text()).toContain("did not provide a text-only reply");
		expect(faux.state.callCount).toBe(14);
		await expect(readFile(join(cwd, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
	},
);
