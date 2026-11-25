import { EventEmitter } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { shellLiteral } from "../../src/cli/session.ts";
import { bindShutdownSignals, requestChildShutdown } from "../../src/cli/signals.ts";
import * as interactive from "../../src/modes/interactive/index.ts";
import { DARK_THEME } from "../../src/ui/index.ts";
import { capture, fixture } from "./fixture.ts";

it("quotes resume paths literally for PowerShell and POSIX shells", () => {
	expect(shellLiteral("C:\\Users\\O'Neil\\$project\\chat.jsonl", "win32")).toBe(
		"'C:\\Users\\O''Neil\\$project\\chat.jsonl'",
	);
	expect(shellLiteral("/tmp/O'Neil/$project/chat.jsonl", "darwin")).toBe("'/tmp/O'\\''Neil/$project/chat.jsonl'");
});

it("delivers Windows Ctrl+Break to a worker over IPC and falls back to stdin EOF", () => {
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
	worker.emit("SIGBREAK");
	expect(shutdown).not.toHaveBeenCalled();
	host.emit("SIGBREAK");
	expect(shutdown).toHaveBeenCalledWith("SIGBREAK", 149);
	expect(kill).not.toHaveBeenCalled();
	child.connected = false;
	host.emit("SIGINT");
	expect(end).toHaveBeenCalledOnce();
	closeWorker();
	closeHost();
	expect(worker.listenerCount("message")).toBe(0);
	expect(host.listenerCount("SIGBREAK")).toBe(0);
});

it("passes hook declarations and diagnostics and reloads trust-gated resources for the interactive host", async () => {
	const { cwd, agentDir, baseArgs, run } = await fixture();
	const projectDir = join(cwd, ".bpi");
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
	const host = vi.spyOn(interactive, "runInteractiveMode").mockImplementationOnce(async (runtime, options) => {
		const diagnostics = options?.hookDiagnostics;
		expect(typeof diagnostics === "function" ? diagnostics() : diagnostics).toContainEqual(
			expect.objectContaining({ message: expect.stringContaining("unknown event") }),
		);
		expect(options?.hooks?.().map(({ command }) => command)).toEqual(["echo user-hook"]);
		expect(options?.workspaceInFooter).toBe(true);
		expect(runtime.settingsManager.getThemeSetting()).toBe("explicit");
		expect(options?.themes?.().map(({ name }) => name)).toEqual(["explicit"]);
		const trust = options?.trust;
		if (!trust) throw new Error("Missing CLI trust configuration");
		expect(trust.decision).toBe("untrusted");
		await runtime.initialize();
		await trust.apply("session", new AbortController().signal);
		expect(runtime.projectTrusted).toBe(true);
		expect(options?.hooks?.().map(({ command }) => command)).toEqual(["echo user-hook", "echo project-hook"]);
		return 0;
	});
	try {
		const result = run(
			[...baseArgs, "--no-session", "--no-approve", "--use-theme", "explicit", "--no-themes", "--theme", explicitTheme],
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
	expect(imports[3]).toContain('from "../../ui/index.ts"');
	expect(imports.join("\n")).not.toMatch(/from "[^"]*\/(?:config\/paths|ui\/theme\/load)\.ts"/);
});
