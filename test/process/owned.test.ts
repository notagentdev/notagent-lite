import { type ChildProcess, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { execFileCaptured, type ProcessHost, type SpawnProcess, spawnOwned } from "../../src/process/index.ts";
import { posixOnly } from "../platform.ts";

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
	const failed = await execFileCaptured("notagent-lite-missing-executable-by-design", [], options);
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

posixOnly("requires POSIX process groups, signals, and process semantics").suite("POSIX process groups", () => {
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
		// The kill was issued; the kernel may still report the process as exiting for a moment.
		await expect
			.poll(
				async () => {
					const state = await execFileCaptured("ps", ["-o", "stat=", "-p", String(pid)], { cwd, maxBytes: 32 });
					return state.stdout.trim();
				},
				{ timeout: 10_000, interval: 50 },
			)
			.toMatch(/^(?:Z.*)?$/);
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

	test("keeps ownership after a shell exits with a quiet descendant", async () => {
		const root = `
			const child = require("node:child_process").spawn(process.execPath,
				["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
			console.log(child.pid);
			child.unref();
		`;
		const result = await execFileCaptured(node, ["-e", root], { cwd, ownTreeUntilExit: true, maxBytes: 100 });
		const pid = Number(result.stdout.trim());
		try {
			expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true, descendantsStopped: true });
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
			expect(result.outcome).toEqual({
				kind: "signaled",
				signal: "SIGTERM",
				drained: false,
				descendantsStopped: true,
			});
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
	const invocations: Parameters<SpawnProcess>[] = [];
	let launchedRoot: ChildProcess | undefined;
	const host: ProcessHost = {
		platform: "win32",
		env: { systemroot: "D:\\Windows" },
		spawn(file, args, options) {
			invocations.push([file, args, options]);
			if (file === node) {
				launchedRoot = spawn(file, args, options);
				return launchedRoot;
			}
			return spawn(node, ["-e", `setTimeout(() => process.exit(${taskkillCode}), 100)`], options);
		},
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
			spawn(file, args, options) {
				launches.push(file);
				const child = spawn(file, args, options);
				child.once("exit", () => exited.resolve());
				return child;
			},
		};
		// unref alone leaves Windows children in the root Node process's kill-on-close job.
		const script = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'],
		{ detached: process.platform === "win32", stdio: ['ignore', 'inherit', 'inherit'] }).unref();`;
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
		spawn(file, args, options) {
			if (file === node) return spawn(file, args, options);
			return spawn(node, ["-e", "process.exit(128)"], options);
		},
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
		spawn(file, args, options) {
			launches.push(file);
			return spawn(file, args, options);
		},
	};
	const script = `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'],
		{ detached: process.platform === "win32", stdio: 'ignore' });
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
		spawn(file, args, options) {
			const child =
				file === node
					? spawn(file, args, options)
					: spawn(node, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
			if (child.pid !== undefined) pids.push(child.pid);
			return child;
		},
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

test("a Windows taskkill race reports possible descendants without a cleanup error once the root is gone", async () => {
	const controller = new AbortController();
	let root: ChildProcess | undefined;
	const attempts: string[] = [];
	const probes: number[] = [];
	const host: ProcessHost = {
		platform: "win32",
		env: { SYSTEMROOT: "D:\\Windows" },
		spawn(executable, args, options) {
			attempts.push(executable);
			if (executable !== node) return spawn(node, ["-e", "process.exit(128)"], options);
			root = spawn(executable, args, options);
			return root;
		},
		kill(pid, signal) {
			expect(signal).toBe(0);
			probes.push(pid);
			throw Object.assign(new Error("root no longer present"), { code: "ESRCH" });
		},
	};
	const child = spawnOwned(node, ["-e", "setTimeout(() => {}, 3000)"], { cwd, signal: controller.signal }, host);
	try {
		controller.abort();
		await child.kill();
		expect(await child.done).toEqual({ kind: "aborted", drained: false, descendantsMayBeRunning: true });
		expect(attempts).toEqual([node, "D:\\Windows\\System32\\taskkill.exe"]);
		expect(probes).toEqual([child.pid]);
	} finally {
		root?.kill();
	}
});
