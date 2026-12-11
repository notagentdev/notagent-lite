import { getEventListeners, once } from "node:events";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import {
	execFileCaptured,
	type OwnedStdioProcess,
	processHost,
	type SpawnOwnedStdioOptions,
	spawnOwnedStdio,
} from "../../src/process/index.ts";
import { posixOnly } from "../platform.ts";

const fixture = fileURLToPath(new URL("./stdio-fixture.ts", import.meta.url));
const options = { cwd: dirname(fixture), env: { STDIO_FIXTURE_ENV: "from explicit env" }, graceMs: 500 };

function start(role: string, overrides: Partial<SpawnOwnedStdioOptions> = {}) {
	return spawnOwnedStdio(process.execPath, [fixture, role], { ...options, ...overrides });
}

function readOutput(child: OwnedStdioProcess) {
	let stdout = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	return () => stdout;
}

function exists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

test("exchanges several round trips through open pipes and reports a cooperative EOF exit", async () => {
	const child = await start("echo");
	const output = readOutput(child);
	const diagnostic = once(child.stderr, "data");
	try {
		for (const line of ["first", "日本語", "third"]) {
			child.stdin.write(`${line}\n`);
			await expect
				.poll(output)
				.toContain(JSON.stringify({ line, cwd: options.cwd, env: options.env.STDIO_FIXTURE_ENV }));
		}
		expect(String((await diagnostic)[0])).toBe("diagnostic\n");
		const stop = child.stop();
		expect(child.stop()).toBe(stop);
		const outcome = { kind: "exited", code: 7, drained: true };
		await expect(stop).resolves.toEqual({ kind: "exited", outcome });
		await expect(child.done).resolves.toEqual(outcome);
		expect(exists(child.pid)).toBe(false);
	} finally {
		await child.stop();
	}
});

test("drains a full stderr pipe when the caller only reads stdout", async () => {
	const child = await start("flood");
	const output = readOutput(child);
	try {
		await expect.poll(output).toContain("flushed\n");
		child.stdin.write("still answering\n");
		await expect.poll(output).toContain('"line":"still answering"');
	} finally {
		await child.stop();
	}
});

test("rejects a missing executable with the spawn error", async () => {
	await expect(spawnOwnedStdio("notagent-lite-missing-stdio-executable", [], options)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("rejects a pre-aborted launch with the abort reason", async () => {
	const reason = new Error("generation stopped");
	await expect(start("echo", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
});

test("rejects an invalid teardown deadline", async () => {
	await expect(start("echo", { drainMs: Infinity })).rejects.toThrow("Invalid process deadline");
});

posixOnly("requires POSIX process groups and signals").suite("Owned stdio on POSIX", () => {
	test("force-terminates a child that ignores EOF and SIGTERM within the shutdown bound", async () => {
		const child = await start("leaf", { graceMs: 50, drainMs: 300 });
		const output = readOutput(child);
		try {
			await expect.poll(output).toContain(`leaf:${child.pid}`);
			const before = performance.now();
			await expect(child.stop()).resolves.toEqual({
				kind: "terminated",
				outcome: { kind: "signaled", signal: "SIGKILL", drained: true },
			});
			expect(performance.now() - before).toBeLessThan(1_500);
			expect(exists(child.pid)).toBe(false);
		} finally {
			await child.stop();
		}
	});

	test.each(["stop", "abort", "leader exit"] as const)(
		"cleans up the branch and pipe-holding grandchild after %s",
		async (scenario) => {
			const controller = new AbortController();
			const child = await start(scenario === "leader exit" ? "controlled-orphan" : "tree", {
				signal: controller.signal,
				graceMs: 30,
				drainMs: scenario === "leader exit" ? 50 : 150,
			});
			const output = readOutput(child);
			try {
				await expect.poll(output).toMatch(/branch:\d+/);
				await expect.poll(output).toMatch(/leaf:\d+/);
				const descendants = [...output().matchAll(/(?:branch|leaf):(\d+)/g)].map((match) => Number(match[1]));
				expect(descendants).toHaveLength(2);
				for (const pid of descendants) expect(exists(pid)).toBe(true);
				if (scenario === "leader exit") {
					child.stdin.write("exit");
					await expect(child.done).resolves.toEqual({
						kind: "exited",
						code: 0,
						drained: false,
						descendantsMayBeRunning: true,
					});
					expect(exists(child.pid)).toBe(false);
				}
				if (scenario === "abort") {
					controller.abort();
					// Abort must close the tree without any explicit call to stop.
					await expect(child.done).resolves.toMatchObject({ kind: "signaled", signal: "SIGKILL", drained: true });
				}
				await expect(child.stop()).resolves.toMatchObject({ kind: "terminated", outcome: { drained: true } });
				expect(exists(child.pid)).toBe(false);
				for (const pid of descendants) {
					// An orphan may be a zombie until the OS reaps it. It no longer holds pipes or executes.
					await expect
						.poll(async () => {
							const status = await execFileCaptured("ps", ["-o", "stat=", "-p", String(pid)], {
								cwd: options.cwd,
								maxBytes: 32,
							});
							return status.stdout.trim();
						})
						.toMatch(/^(?:Z.*)?$/);
				}
			} finally {
				await child.stop();
			}
		},
	);

	test("sweeps redirected descendants on natural leader exit without waiting for stop", async () => {
		const child = await start("redirected");
		const output = readOutput(child);
		try {
			await expect(child.done).resolves.toEqual({ kind: "exited", code: 0, drained: true });
			const descendant = Number(output().trim().split(":")[1]);
			expect(descendant).toBeGreaterThan(0);
			await expect
				.poll(async () => {
					const result = await execFileCaptured("ps", ["-o", "stat=", "-p", String(descendant)], {
						cwd: options.cwd,
						maxBytes: 32,
					});
					return result.stdout.trim();
				})
				.toMatch(/^(?:Z.*)?$/);
		} finally {
			await child.stop();
		}
	});

	test("lets the caller process exit after stop even when tree signaling fails", async () => {
		const moduleUrl = new URL("../../src/process/index.ts", import.meta.url);
		const caller = `
			import { processHost, spawnOwnedStdio } from ${JSON.stringify(moduleUrl.href)};
			const host = { ...processHost, kill() { throw new Error("tree access denied"); } };
			const child = await spawnOwnedStdio(process.execPath, [process.argv[1], "leaf"],
				{ cwd: process.cwd(), env: {}, graceMs: 20, drainMs: 30 }, host);
			console.log(child.pid);
			const { kind, terminationError, outcome } = await child.stop();
			console.log(JSON.stringify({ kind, error: terminationError?.message, outcome: outcome.kind,
				destroyed: child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed }));
		`;
		const result = await execFileCaptured(process.execPath, ["--input-type=module", "-e", caller, fixture], {
			cwd: options.cwd,
			maxBytes: 1024,
			timeoutMs: 2_000,
		});
		const pid = Number(result.stdout.split("\n")[0]);
		try {
			expect(result.outcome).toEqual({ kind: "exited", code: 0, drained: true });
			expect(result.stdout).toContain(
				JSON.stringify({ kind: "incomplete", error: "tree access denied", outcome: "aborted", destroyed: true }),
			);
		} finally {
			if (pid > 0 && exists(pid)) process.kill(pid, "SIGKILL");
		}
	});
});

test("kills a running server's tree when the caller process exits without stopping it", async () => {
	const moduleUrl = new URL("../../src/process/index.ts", import.meta.url);
	const caller = `
		import { spawnOwnedStdio } from ${JSON.stringify(moduleUrl.href)};
		const child = await spawnOwnedStdio(process.execPath, [process.argv[1], "lingering"],
			{ cwd: process.cwd(), env: {} });
		child.stdout.setEncoding("utf8").once("data", (line) => {
			console.log(line.trim());
			throw new Error("simulated crash");
		});
	`;
	const result = await execFileCaptured(process.execPath, ["--input-type=module", "-e", caller, fixture], {
		cwd: options.cwd,
		maxBytes: 4096,
		timeoutMs: 5_000,
	});
	const pid = Number(/lingering:(\d+)/.exec(result.stdout)?.[1]);
	try {
		expect(result.outcome).toMatchObject({ kind: "exited", code: 1 });
		expect(pid).toBeGreaterThan(0);
		await vi.waitFor(() => expect(exists(pid)).toBe(false), { timeout: 3_000 });
	} finally {
		if (pid > 0 && exists(pid)) process.kill(pid, "SIGKILL");
	}
});

test("releases the caller's abort listener after a natural close", async () => {
	const controller = new AbortController();
	for (let index = 0; index < 5; index++) {
		const child = await spawnOwnedStdio(process.execPath, ["-e", "0"], { ...options, signal: controller.signal });
		await expect(child.done).resolves.toMatchObject({ kind: "exited", drained: true });
	}
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

posixOnly("requires POSIX process groups and signals").test(
	"never signals a swept process group on late abort or stop",
	async () => {
		const controller = new AbortController();
		const kill = vi.fn<typeof process.kill>((pid, signal) => process.kill(pid, signal));
		const child = await spawnOwnedStdio(
			process.execPath,
			["-e", "0"],
			{ ...options, signal: controller.signal },
			{
				...processHost,
				kill,
			},
		);
		await expect(child.done).resolves.toMatchObject({ kind: "exited", drained: true });
		expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
		kill.mockClear();
		controller.abort();
		await expect(child.stop()).resolves.toMatchObject({ kind: "exited", outcome: { drained: true } });
		expect(kill).not.toHaveBeenCalled();
	},
);
