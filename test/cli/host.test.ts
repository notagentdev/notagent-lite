import { type ChildProcess, execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { openSync, WriteStream } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join, win32 } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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

it("answers without probing a blocked Windows shell when no tools or hooks need one", async () => {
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
	expect(access).not.toHaveBeenCalled();
});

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
			if (!options.env?.NOTAGENT_LITE_POWERSHELL_SCRIPT) {
				return spawn(process.execPath, ["-e", "console.log('notagent-lite-Core:7.6')"], { ...options, cwd });
			}
			tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...options, cwd });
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
						expect(path).toBe(executable);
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
