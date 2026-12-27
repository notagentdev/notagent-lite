import { access, readFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { expect, test } from "vitest";
import { HookDispatcher, HookRunner } from "../../src/hooks/index.ts";
import { execFileCaptured, type OwnedProcess, spawnOwned } from "../../src/process/index.ts";
import { resolveShellBackend } from "../../src/tools/index.ts";
import { posixOnly } from "../platform.ts";
import { backend, command, declaration, emit, workspace } from "./helpers.ts";

const cwd = workspace();
const runner = new HookRunner(backend);
const run = (script: string) => runner.run(declaration("Stop", script), cwd(), "{}\n");
const prompt = { event: "UserPromptSubmit", prompt: "run" } as const;
const writeLater = "setTimeout(() => require('node:fs').writeFileSync('survived', 'yes'), 1300);";

function killIfAlive(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

function startsDescendant(source: string, options: { detached?: boolean; inheritPipes?: boolean } = {}) {
	const spawnOptions = options.inheritPipes ? '["ignore", 1, 2]' : '"ignore"';
	return `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(source)}],
		{ detached: ${options.detached ?? false}, stdio: ${spawnOptions} });
		console.log(child.pid); child.unref();`;
}

test("Captures streams independently and bounds both bytes and UTF-16 scalar output", async () => {
	const result = await run(
		command("process.stdout.write('🌱'.repeat(25_000)); process.stderr.write('y'.repeat(25_000));"),
	);
	expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
	expect(result.stdout).toEqual({ text: `${"🌱".repeat(1_999)}…`, truncated: true });
	expect(result.stderr).toEqual({ text: `${"y".repeat(3_999)}…`, truncated: true });
});

test("Decodes invalid UTF-8 lossily and preserves short streams as captured", async () => {
	const result = await run(
		command("process.stdout.write(Buffer.from([0x61, 0xff, 0x62])); process.stderr.write('ok');"),
	);
	expect(result.stdout).toEqual({ text: "a�b", truncated: false });
	expect(result.stderr).toEqual({ text: "ok", truncated: false });
});

test("Settles when the child ignores an input larger than a pipe buffer", async () => {
	const hook = declaration("Stop", emit("done"));
	const result = await runner.run(hook, cwd(), "x".repeat(1_000_000));
	expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
	expect(result.stdout.text).toBe("done");
});

test("Reports spawn failures using the owned process result", async () => {
	const failed = new HookRunner({
		...backend,
		run: (script, options) => spawnOwned(join(cwd(), "missing-executable"), [], options),
	});
	const result = await failed.run(declaration("Stop", "missing"), cwd(), "{}\n");
	expect(result.outcome.kind).toBe("spawn-error");
	expect(result.stderr.text).toContain("ENOENT");
});

test("Does not call the shell backend for a pre-cancelled invocation", async () => {
	let calls = 0;
	const observed = {
		...backend,
		run: (...args: Parameters<typeof backend.run>) => {
			calls++;
			return backend.run(...args);
		},
	};
	const hook = declaration("UserPromptSubmit", emit("would run"));
	const signal = AbortSignal.abort();
	const result = await new HookRunner(observed).run(hook, cwd(), "{}\n", signal);
	expect(result.outcome.kind).toBe("aborted");
	const dispatch = new HookDispatcher({ cwd: cwd(), backend: observed, hooks: [hook] });
	expect(await dispatch.dispatch(prompt, signal)).toEqual({ status: "cancelled", diagnostics: [] });
	expect(calls).toBe(0);
});

test.each(["UserPromptSubmit", "Stop"] as const)(
	"Cancels a running %s chain without denial or later commands",
	async (event) => {
		const controller = new AbortController();
		const hooks = [
			declaration(
				event,
				command(
					"require('node:fs').writeFileSync('started', 'yes'); process.stdout.write('{partial'); setInterval(() => {}, 1000);",
				),
			),
			declaration(event, command("require('node:fs').writeFileSync('later', 'ran');")),
		];
		const dispatch = new HookDispatcher({ cwd: cwd(), backend, hooks });
		const result = dispatch.dispatch(event === "Stop" ? { event } : prompt, controller.signal);
		try {
			await expect.poll(() => readFile(join(cwd(), "started"), "utf8")).toBe("yes");
		} finally {
			controller.abort();
		}
		expect(await result).toEqual({ status: "cancelled", diagnostics: [] });
		await expect(access(join(cwd(), "later"))).rejects.toMatchObject({ code: "ENOENT" });
	},
);

posixOnly("uses the POSIX shell exec fixture").test.each(["timeout", "cancel"] as const)(
	"Terminates the hook and its owned descendant on %s",
	async (kind) => {
		const hook = declaration(
			"Stop",
			command(
				`${startsDescendant(writeLater)} require('node:fs').writeFileSync('started', 'yes'); setInterval(() => {}, 1000);`,
			),
			{ timeout_ms: kind === "timeout" ? 600 : 5_000 },
		);
		const controller = new AbortController();
		const result = runner.run(hook, cwd(), "{}\n", controller.signal);
		await expect.poll(() => readFile(join(cwd(), "started"), "utf8")).toBe("yes");
		if (kind === "cancel") controller.abort();
		expect((await result).outcome.kind).toBe(kind === "timeout" ? "timeout" : "aborted");
		await setTimeout(1_350);
		await expect(access(join(cwd(), "survived"))).rejects.toMatchObject({ code: "ENOENT" });
	},
);

posixOnly("uses POSIX detached processes and signal-based PID checks").test(
	"Leaves a detached descendant with redirected streams running after normal exit",
	async () => {
		const result = await run(command(startsDescendant("setTimeout(() => {}, 10_000);", { detached: true })));
		const pid = Number(result.stdout.text.trim());
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		try {
			expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
			expect(result.pipeCleanup).toBe(false);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			killIfAlive(pid);
		}
	},
);

const hasPwsh =
	process.platform !== "win32" &&
	(
		await Promise.all(
			(process.env.PATH ?? "")
				.split(delimiter)
				.filter(isAbsolute)
				.map(async (directory) => {
					try {
						await access(join(directory, "pwsh"));
						return true;
					} catch (error) {
						if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))
							return false;
						throw error;
					}
				}),
		)
	).some(Boolean);

const holder = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 12_000);";
const shHook = command(`${startsDescendant(holder, { inheritPipes: true })}
	require('node:fs').writeFileSync('child.pid', String(child.pid));`);
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const psHook = `
	$info = [System.Diagnostics.ProcessStartInfo]::new()
	$info.FileName = ${psQuote(process.execPath)}
	$info.ArgumentList.Add('-e')
	$info.ArgumentList.Add(${psQuote(holder)})
	$proc = [System.Diagnostics.Process]::Start($info)
	[IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory, 'child.pid'), [string]$proc.Id)
`;

for (const { shell, script, available } of [
	{ shell: "sh", script: shHook, available: true },
	{ shell: "pwsh", script: psHook, available: hasPwsh },
]) {
	posixOnly("checks POSIX process-group cleanup with ps", available).test(
		`Terminates a descendant retaining stdout after a timely ${shell} hook exit`,
		async () => {
			const selected = shell === "pwsh" ? await resolveShellBackend({ shell }) : backend;
			const hook = declaration("Stop", script, { timeout_ms: 1_500 });
			let processRun: OwnedProcess | undefined;
			const dispatch = new HookDispatcher({
				cwd: cwd(),
				hooks: [hook],
				backend: {
					...selected,
					run(command, options) {
						processRun = selected.run(command, options);
						return processRun;
					},
				},
			});
			const started = performance.now();
			const result = await dispatch.dispatch({ event: "Stop" });
			const elapsed = performance.now() - started;
			const pid = Number(await readFile(join(cwd(), "child.pid"), "utf8"));
			expect(Number.isInteger(pid) && pid > 0).toBe(true);
			try {
				expect(await processRun?.done).toEqual({
					kind: "exited",
					code: 0,
					drained: false,
					descendantsStopped: true,
				});
				if (shell === "pwsh" && processRun) {
					await Promise.all([finished(processRun.stdout), finished(processRun.stderr)]);
				}
				expect(result).toEqual({
					status: "completed",
					diagnostics: [
						{
							level: "warning",
							kind: "pipe-cleanup",
							event: "Stop",
							source: hook.source,
							command: hook.command,
							message: expect.stringContaining("required output pipe cleanup"),
						},
					],
				});
				expect(elapsed).toBeGreaterThanOrEqual(1_900);
				expect(elapsed).toBeLessThan(5_000);
				await expect
					.poll(async () => {
						const state = await execFileCaptured("ps", ["-o", "stat=", "-p", String(pid)], {
							cwd: cwd(),
							maxBytes: 32,
						});
						return state.stdout.trim();
					})
					.toMatch(/^(?:Z.*)?$/);
			} finally {
				killIfAlive(pid);
			}
		},
		8_000,
	);
}

posixOnly("uses a detached POSIX process group with inherited pipes").test(
	"Bounds drain when a detached descendant keeps the pipes open",
	async () => {
		const hook = declaration(
			"Stop",
			command(`${startsDescendant("setTimeout(() => {}, 12_000);", { detached: true, inheritPipes: true })}
				require('node:fs').writeFileSync('child.pid', String(child.pid));`),
		);
		const dispatch = new HookDispatcher({ cwd: cwd(), backend, hooks: [hook] });
		const started = performance.now();
		const result = await dispatch.dispatch({ event: "Stop" });
		const pid = Number(await readFile(join(cwd(), "child.pid"), "utf8"));
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		try {
			expect(result).toEqual({
				status: "completed",
				diagnostics: [
					{
						level: "warning",
						kind: "pipe-cleanup",
						event: "Stop",
						source: hook.source,
						command: hook.command,
						message: expect.stringContaining("required output pipe cleanup"),
					},
				],
			});
			expect(performance.now() - started).toBeGreaterThanOrEqual(1_900);
			expect(performance.now() - started).toBeLessThan(4_800);
		} finally {
			process.kill(pid, "SIGKILL");
		}
	},
	7_000,
);

posixOnly("uses a detached POSIX process group that survives termination of the root group").test(
	"Settles a timeout without waiting for EOF from a detached descendant",
	async () => {
		const hook = declaration(
			"Stop",
			command(`${startsDescendant("setTimeout(() => {}, 12_000);", { detached: true, inheritPipes: true })}
				require('node:fs').writeFileSync('child.pid', String(child.pid));
				setInterval(() => {}, 1000);`),
			{ timeout_ms: 700 },
		);
		const result = await runner.run(hook, cwd(), "{}\n");
		const pid = Number(await readFile(join(cwd(), "child.pid"), "utf8"));
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		try {
			expect(result.outcome).toEqual({ kind: "timeout" });
			expect(result.durationMs).toBeLessThan(4_500);
		} finally {
			process.kill(pid, "SIGKILL");
		}
	},
	6_000,
);

posixOnly("requires a Bash prefix using printf").test(
	"A session shell prefix does not alter a hook’s structured verdict",
	async () => {
		const prefixed = await resolveShellBackend({ shell: "bash", shellCommandPrefix: "printf 'session banner\\n'" });
		const unprefixed = await resolveShellBackend({ shell: "bash", shellPath: prefixed.executable });
		const hook = declaration(
			"UserPromptSubmit",
			emit(JSON.stringify({ hook_output: { decision: "deny", reason: "guard" } })),
		);
		const sessionOutput = await new HookRunner(prefixed).run(hook, cwd(), "{}\n");
		expect(sessionOutput.stdout.text).toMatch(/^session banner\n/);

		const dispatch = new HookDispatcher({ cwd: cwd(), backend: unprefixed, hooks: [hook] });
		expect(await dispatch.dispatch(prompt)).toEqual({
			status: "completed",
			decision: "deny",
			reason: "guard",
			diagnostics: [],
		});
	},
);
