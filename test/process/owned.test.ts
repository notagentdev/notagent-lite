import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { execFileCaptured, type ProcessHost, spawnOwned } from "../../src/process/index.ts";

const cwd = process.cwd();
const node = process.execPath;

function killIfAlive(pid: number) {
	if (pid <= 0 || !Number.isInteger(pid)) return;
	try {
		process.kill(pid);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

test("feeds text to stdin and closes it, preserving the process exit code", async () => {
	const result = await execFileCaptured(node, ["-e", `process.stdin.pipe(process.stdout); process.exitCode = 7;`], {
		cwd,
		stdin: "line 1\n日本語\n",
		maxBytes: 1024,
	});
	expect(result).toEqual({
		stdout: "line 1\n日本語\n",
		stderr: "",
		outcome: { kind: "exited", code: 7, drained: true },
		truncated: false,
	});
});

test("decodes stdout and stderr independently while applying a shared byte cap", async () => {
	const code = `const a=Buffer.from('漢'); process.stdout.write(a.subarray(0, 1));
		setTimeout(() => process.stderr.write('é'), 30);
		setTimeout(() => process.stdout.write(a.subarray(1)), 70);
		setTimeout(() => process.stderr.write('末'), 100);`;
	const result = await execFileCaptured(node, ["-e", code], { cwd, maxBytes: 6 });
	expect(result).toEqual({
		stdout: "漢",
		stderr: "é",
		outcome: { kind: "exited", code: 0, drained: true },
		truncated: true,
	});
});

test("reports launch failures and pre-aborted requests as distinct outcomes", async () => {
	const options = { cwd, maxBytes: 20 };
	const failed = await execFileCaptured("bpi-missing-executable-by-design", [], options);
	expect(failed.outcome).toMatchObject({ kind: "spawn-error", error: { code: "ENOENT" } });
	const skipped = await execFileCaptured(node, [], { ...options, signal: AbortSignal.abort() });
	expect(skipped).toEqual({ outcome: { kind: "aborted" }, stdout: "", stderr: "", truncated: false });
});

test("reports timeouts separately from abort and repeated kill requests", async () => {
	const args = ["-e", "setInterval(() => {}, 1000)"];
	const timed = await execFileCaptured(node, args, { cwd, timeoutMs: 60, maxBytes: 10 });
	expect(timed.outcome).toEqual({ kind: "timeout" });

	const controller = new AbortController();
	const child = spawnOwned(node, args, { cwd, signal: controller.signal });
	controller.abort();
	const first = child.kill();
	expect(child.kill()).toBe(first);
	await first;
	expect(await child.done).toEqual({ kind: "aborted" });
});

describe.skipIf(process.platform === "win32")("POSIX process groups", () => {
	test("escalates a timeout and stops a grandchild that ignores SIGTERM", async () => {
		const grandchild = `process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);`;
		const root = `
			process.on('SIGTERM', () => {});
			require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}],
				{ stdio: ['ignore', 'inherit', 'inherit'] });
			setInterval(() => {}, 1000);`;
		const result = await execFileCaptured(node, ["-e", root], { cwd, timeoutMs: 650, maxBytes: 100 });
		expect(result.outcome).toEqual({ kind: "timeout" });
		const pid = Number(result.stdout.trim());
		expect(pid).toBeGreaterThan(0);
		const state = await execFileCaptured("ps", ["-o", "stat=", "-p", String(pid)], { cwd, maxBytes: 32 });
		expect(state.stdout.trim()).toMatch(/^(?:Z.*)?$/);
	});

	test("ends drain on an absolute deadline even if an orphan keeps writing", async () => {
		const writer =
			"console.log(process.pid); setInterval(() => process.stdout.write('tick\\n'), 20); setTimeout(() => process.exit(0), 2500);";
		const root = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}],
				{ stdio: ['ignore', 'inherit', 'inherit'] }).unref();`;
		const start = performance.now();
		const result = await execFileCaptured(node, ["-e", root], { cwd, drainMs: 175, timeoutMs: 1500, maxBytes: 300 });
		const pid = Number(result.stdout.split("\n")[0]);
		try {
			expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: false, descendantsMayBeRunning: true });
			expect(result.stdout).toMatch(/\d+\ntick/);
			expect(performance.now() - start).toBeLessThan(1200);
		} finally {
			killIfAlive(pid);
		}
	});

	test("preserves a timely exit when the default drain window outlasts the execution timeout", async () => {
		const root = `const child = require('node:child_process').spawn(process.execPath,
			['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
			console.log(child.pid); child.unref(); process.exitCode = 7;`;
		const result = await execFileCaptured(node, ["-e", root], {
			cwd,
			timeoutMs: 500,
			maxBytes: 100,
		});
		const pid = Number(result.stdout.trim());
		try {
			expect(result.outcome).toEqual({ kind: "exited", code: 7, drained: false, descendantsMayBeRunning: true });
			expect(pid).toBeGreaterThan(0);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			killIfAlive(pid);
		}
	});

	test("terminates the group after a signaled root leaves an inherited pipe open", async () => {
		const root = `const child = require('node:child_process').spawn(process.execPath,
			['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000)'],
			{ stdio: ['ignore', 'ignore', 'inherit'] });
			console.log(child.pid); child.unref(); process.kill(process.pid, 'SIGTERM');`;
		const result = await execFileCaptured(node, ["-e", root], {
			cwd,
			drainMs: 200,
			afterDrain: "terminate",
			maxBytes: 100,
		});
		const pid = Number(result.stdout.trim());
		try {
			expect(result.outcome).toEqual({ kind: "signaled", signal: "SIGTERM", drained: false });
			expect(pid).toBeGreaterThan(0);
			await expect
				.poll(async () => {
					const state = await execFileCaptured("ps", ["-o", "stat=", "-p", String(pid)], { cwd, maxBytes: 32 });
					return state.stdout.trim();
				})
				.toMatch(/^(?:Z.*)?$/);
		} finally {
			killIfAlive(pid);
		}
	});
});

test.each([0, 3])("awaits the hidden Windows taskkill helper and reports status %i", async (taskkillCode) => {
	const invocations: unknown[][] = [];
	let launchedRoot: ReturnType<typeof spawn> | undefined;
	const host: ProcessHost = {
		platform: "win32",
		env: { systemroot: "D:\\Windows" },
		spawn: new Proxy(spawn, {
			apply(target, receiver, args) {
				invocations.push(args);
				const [file, , options] = args;
				if (file === node) {
					launchedRoot = Reflect.apply(target, receiver, args);
					return launchedRoot;
				}
				return spawn(node, ["-e", `setTimeout(() => process.exit(${taskkillCode}), 100)`], options);
			},
		}),
	};
	const child = spawnOwned(node, ["-e", "setTimeout(() => {}, 3000)"], { cwd }, host);
	try {
		const killed = child.kill();
		const result = Promise.allSettled([killed, child.done]);
		const first = await Promise.race([result, delay(25, "pending")]);
		expect(first).toBe("pending");
		expect(invocations).toEqual([
			[node, expect.any(Array), expect.objectContaining({ windowsHide: true, detached: false })],
			[
				"D:\\Windows\\System32\\taskkill.exe",
				["/T", "/F", "/PID", String(child.pid)],
				expect.objectContaining({ windowsHide: true }),
			],
		]);
		const [kill, done] = await result;
		expect(kill.status).toBe(taskkillCode === 0 ? "fulfilled" : "rejected");
		expect(done).toMatchObject({
			status: "fulfilled",
			value:
				taskkillCode === 0
					? { kind: "aborted" }
					: { kind: "aborted", terminationError: { message: expect.stringContaining("taskkill failed") } },
		});
	} finally {
		launchedRoot?.kill();
	}
});

test.each(["cutoff", "abort"])(
	"A Windows pipe-holding descendant is reported as potentially live after the root exits (%s)",
	async (mode) => {
		const exited = Promise.withResolvers<void>();
		const launches: string[] = [];
		const host: ProcessHost = {
			platform: "win32",
			env: {},
			spawn: new Proxy(spawn, {
				apply(target, receiver, args) {
					launches.push(args[0]);
					const child: ReturnType<typeof spawn> = Reflect.apply(target, receiver, args);
					child.once("exit", () => exited.resolve());
					return child;
				},
			}),
		};
		const script = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'],
		{ stdio: ['ignore', 'inherit', 'inherit'] }).unref();`;
		const child = spawnOwned(node, ["-e", script], { cwd, drainMs: 30, afterDrain: "terminate" }, host);
		await exited.promise;
		if (mode === "abort") await child.kill();
		expect(await child.done).toEqual({
			...(mode === "abort" ? { kind: "aborted" } : { kind: "exited", code: 0 }),
			drained: false,
			descendantsMayBeRunning: true,
		});
		expect(launches).toEqual([node]);
	},
);

test("A timed-out process preserves its timeout even when tree cleanup fails", async () => {
	const host: ProcessHost = {
		platform: "win32",
		env: {},
		spawn: new Proxy(spawn, {
			apply(target, receiver, args) {
				if (args[0] === node) return Reflect.apply(target, receiver, args);
				return spawn(node, ["-e", "process.exit(128)"], args[2]);
			},
		}),
	};
	const result = await execFileCaptured(
		node,
		["-e", "setTimeout(() => {}, 400)"],
		{
			cwd,
			timeoutMs: 20,
			maxBytes: 100,
		},
		host,
	);
	expect(result.outcome).toMatchObject({
		kind: "timeout",
		terminationError: { message: expect.stringContaining("exit 128") },
		descendantsMayBeRunning: true,
	});
});

test("Ordinary Windows exit preserves a descendant with redirected pipes", async () => {
	const launches: string[] = [];
	const host: ProcessHost = {
		platform: "win32",
		env: {},
		spawn: new Proxy(spawn, {
			apply(target, receiver, args) {
				launches.push(args[0]);
				return Reflect.apply(target, receiver, args);
			},
		}),
	};
	const script = `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'],
		{ stdio: 'ignore' });
		console.log(child.pid);
		child.unref();`;
	const result = await execFileCaptured(
		node,
		["-e", script],
		{ cwd, drainMs: 30, afterDrain: "terminate", maxBytes: 50 },
		host,
	);
	const descendant = Number(result.stdout.trim());
	try {
		expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
		expect(launches).toEqual([node]);
		expect(descendant).toBeGreaterThan(0);
		expect(() => process.kill(descendant, 0)).not.toThrow();
	} finally {
		killIfAlive(descendant);
	}
});

test("A Windows timeout settles even if taskkill never replies", { timeout: 8000 }, async () => {
	const pids: number[] = [];
	const host: ProcessHost = {
		platform: "win32",
		env: {},
		spawn: new Proxy(spawn, {
			apply(target, receiver, args) {
				const child =
					args[0] === node
						? Reflect.apply(target, receiver, args)
						: spawn(node, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
				if (typeof child.pid === "number") pids.push(child.pid);
				return child;
			},
		}),
	};
	const child = spawnOwned(node, ["-e", "setTimeout(() => {}, 20000)"], { cwd, timeoutMs: 25 }, host);
	try {
		await expect(Promise.race([child.done, delay(6500, "still pending", { ref: false })])).resolves.toMatchObject({
			kind: "timeout",
			terminationError: { message: expect.stringContaining("taskkill did not settle") },
		});
	} finally {
		for (const pid of pids) killIfAlive(pid);
	}
});
