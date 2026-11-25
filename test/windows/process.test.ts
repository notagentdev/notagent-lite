import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { spawnOwned } from "../../src/process/index.ts";
import { windowsOnly } from "../platform.ts";

const fixture = fileURLToPath(new URL("./process-tree.ts", import.meta.url));
const cwd = process.cwd();

function signalIfPresent(pid: number, signal: 0 | "SIGKILL"): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

function runTree(role: "tree-root" | "pipe-root", options: Parameters<typeof spawnOwned>[2]) {
	const child = spawnOwned(process.execPath, [fixture, role], options);
	const pids = new Map<string, number>();
	const lines = createInterface({ input: child.stdout });
	const errors: string[] = [];
	child.stderr.setEncoding("utf8").on("data", (message: string) => errors.push(message));
	lines.on("line", (line) => {
		const match = /^(tree-child|leaf):([1-9]\d*)$/.exec(line);
		if (match?.[1] && match[2]) pids.set(match[1], Number(match[2]));
	});
	return {
		child,
		pids,
		diagnostics: () => `Root PID ${child.pid}, descendants ${JSON.stringify([...pids])}, stderr: ${errors.join("")}`,
		async cleanup() {
			try {
				await child.kill();
			} finally {
				lines.close();
				for (const pid of pids.values()) signalIfPresent(pid, "SIGKILL");
			}
		},
	};
}

windowsOnly("requires Windows").suite("Windows process ownership", () => {
	test.each(["timeout", "aborted"] as const)(
		"terminates the root, child and grandchild by PID on %s",
		{ timeout: 20_000 },
		async (kind) => {
			const controller = new AbortController();
			const tree = runTree("tree-root", { cwd, signal: controller.signal, timeoutMs: 6_000 });
			try {
				await expect.poll(() => tree.pids.size, { timeout: 4_000 }).toBe(2);
				const pids = [tree.child.pid, tree.pids.get("tree-child"), tree.pids.get("leaf")];
				expect(new Set(pids).size, tree.diagnostics()).toBe(3);
				for (const pid of pids) {
					if (pid === undefined) throw new Error(tree.diagnostics());
					expect(signalIfPresent(pid, 0), `PID ${pid} should be live before ${kind}`).toBe(true);
				}
				if (kind === "aborted") controller.abort();
				const outcome = await tree.child.done;
				expect(outcome, tree.diagnostics()).toEqual({ kind });
				for (const pid of pids) {
					if (pid === undefined) throw new Error(tree.diagnostics());
					await expect.poll(() => signalIfPresent(pid, 0), { message: `PID ${pid} survived ${kind}` }).toBe(false);
				}
			} finally {
				await tree.cleanup();
			}
		},
	);

	test("reports a live descendant holding an inherited pipe after the root exits", async () => {
		const tree = runTree("pipe-root", { cwd, timeoutMs: 6_000, drainMs: 250, afterDrain: "terminate" });
		try {
			expect(await tree.child.done, tree.diagnostics()).toEqual({
				kind: "exited",
				code: 0,
				drained: false,
				descendantsMayBeRunning: true,
			});
			const pid = tree.pids.get("leaf");
			if (pid === undefined) throw new Error(`Pipe holder PID was not printed. ${tree.diagnostics()}`);
			expect(signalIfPresent(pid, 0), `Pipe holder PID ${pid} should still be live after drain`).toBe(true);
		} finally {
			await tree.cleanup();
		}
	});
});
