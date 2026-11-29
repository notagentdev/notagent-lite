import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { type OwnedStdioProcess, spawnOwnedStdio } from "../../src/process/index.ts";
import { windowsOnly } from "../platform.ts";
import { platformWorkspace } from "./workspace.ts";

const quotedArgs = ['quote"&echo INJECTED&"', '{"a":"b&c"}', '{"pipe":"a|b","redirect":"a>b"}'];

const fixture = fileURLToPath(new URL("../process/stdio-fixture.ts", import.meta.url));

function readOutput(child: OwnedStdioProcess) {
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});
	return () => output;
}

function signalIfPresent(pid: number, signal: 0 | "SIGKILL"): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

windowsOnly("requires Windows batch shims and taskkill").suite("Owned stdio on Windows", () => {
	const workspace = platformWorkspace();

	test.each(["cmd", "bat"])("resolves a .%s shim on the supplied PATH and passes literal arguments", async (suffix) => {
		const cwd = workspace();
		const shim = join(cwd, `fixture shim.${suffix}`);
		await writeFile(shim, `@"${process.execPath}" "${fixture}" echo %*\r\n`);
		const args = ["two words", "amp&pipe|redirect>literal", "trailing\\", "", "café"];
		const child = await spawnOwnedStdio("fixture shim", args, { cwd, env: { Path: cwd, PATHEXT: `.${suffix}` } });
		const output = readOutput(child);
		try {
			child.stdin.write("args\n");
			await expect.poll(output).toContain(JSON.stringify(args));
			await expect(child.stop()).resolves.toMatchObject({
				kind: "exited",
				outcome: { kind: "exited", code: 7, drained: true },
			});
		} finally {
			await child.stop();
		}
	});

	test.each(["cmd", "bat"])("refuses quoted arguments to an unrecognized .%s batch target", async (suffix) => {
		const cwd = workspace();
		await writeFile(join(cwd, `fixture shim.${suffix}`), `@"${process.execPath}" "${fixture}" echo %*\r\n`);
		for (const arg of quotedArgs) {
			await expect(
				spawnOwnedStdio("fixture shim", [arg], { cwd, env: { Path: cwd, PATHEXT: `.${suffix}` } }),
			).rejects.toThrow(RangeError);
		}
	});

	test.each([
		{ directory: ["node_modules", ".bin"], name: "fixture" },
		{ directory: ["node"], name: "npm" },
		{ directory: ["node"], name: "npx" },
		{ directory: ["roaming", "npm"], name: "fixture" },
	])("passes quoted arguments literally through the npm shim $directory $name", async ({ directory, name }) => {
		const cwd = workspace();
		const dir = join(cwd, ...directory);
		await mkdir(dir, { recursive: true });
		// The Windows Node installer puts npm.cmd and npx.cmd next to node.exe.
		if (directory[0] === "node") await writeFile(join(dir, "node.exe"), "");
		await writeFile(join(dir, `${name}.cmd`), `@"${process.execPath}" "${fixture}" echo %*\r\n`);
		const child = await spawnOwnedStdio(name, quotedArgs, {
			cwd,
			env: { Path: dir, PATHEXT: ".CMD", APPDATA: join(cwd, "roaming") },
		});
		const output = readOutput(child);
		try {
			child.stdin.write("args\n");
			await expect.poll(output).toBe(`${JSON.stringify(quotedArgs)}\n`);
		} finally {
			await child.stop();
		}
	});

	test("terminates the tree including the grandchild holding inherited pipes", { timeout: 12_000 }, async () => {
		const child = await spawnOwnedStdio(process.execPath, [fixture, "tree"], {
			cwd: workspace(),
			env: process.env,
			graceMs: 50,
		});
		const output = readOutput(child);
		try {
			await expect.poll(output, { timeout: 4_000 }).toMatch(/leaf:\d+/);
			const descendants = [...output().matchAll(/(?:branch|leaf):(\d+)/g)].map((match) => Number(match[1]));
			expect(descendants).toHaveLength(2);
			await expect(child.stop()).resolves.toMatchObject({ kind: "terminated", outcome: { drained: true } });
			for (const pid of [child.pid, ...descendants]) {
				await expect.poll(() => signalIfPresent(pid, 0)).toBe(false);
			}
		} finally {
			await child.stop();
			for (const match of output().matchAll(/(?:branch|leaf):(\d+)/g)) signalIfPresent(Number(match[1]), "SIGKILL");
		}
	});

	test("reports possible survivors and cuts off the inherited pipes after the leader exits", async () => {
		const child = await spawnOwnedStdio(process.execPath, [fixture, "controlled-orphan"], {
			cwd: workspace(),
			env: process.env,
			drainMs: 150,
		});
		const output = readOutput(child);
		try {
			// Let the descendants announce their PIDs before releasing the leader.
			await expect.poll(output, { timeout: 3_000 }).toMatch(/leaf:\d+/);
			child.stdin.write("exit\n");
			await expect(child.done).resolves.toEqual({
				kind: "exited",
				code: 0,
				drained: false,
				descendantsMayBeRunning: true,
			});
			await expect(child.stop()).resolves.toMatchObject({
				kind: "incomplete",
				descendantsMayBeRunning: true,
			});
			expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
		} finally {
			await child.stop();
			const descendants = [...output().matchAll(/(?:branch|leaf):(\d+)/g)].map((match) => Number(match[1]));
			for (const pid of descendants) signalIfPresent(pid, "SIGKILL");
			// Windows keeps the working directory busy until the detached fixtures exit.
			for (const pid of descendants) await expect.poll(() => signalIfPresent(pid, 0)).toBe(false);
		}
	});
});
