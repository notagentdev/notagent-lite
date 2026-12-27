import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withFileLock } from "../../src/config/index.ts";
import { withPackageLock } from "../../src/packages/store.ts";

let directory: string;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "nal-lock-"));
});
afterEach(async () => {
	vi.useRealTimers();
	await rm(directory, { force: true, recursive: true });
});

it.each([
	["a file", (task: () => Promise<string>) => withFileLock(join(directory, "data.json"), task)],
	["the packages", (task: () => Promise<string>) => withPackageLock(directory, task)],
])("survives the loss of the lock for %s and leaves the lock of the next owner alone", async (...[, run]) => {
	const uncaught: unknown[] = [];
	const listeners = process.listeners("uncaughtException");
	process.removeAllListeners("uncaughtException");
	process.on("uncaughtException", (error) => uncaught.push(error));
	try {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const result = await run(async () => {
			const [lock = ""] = await readdir(directory);
			expect(lock).toMatch(/\.lock$/);
			await rm(join(directory, lock), { recursive: true });
			await mkdir(join(directory, lock));
			// The library tells owners apart by this time.
			await utimes(join(directory, lock), 1_000, 1_000);
			vi.advanceTimersByTime(15_000);
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 50));
			return "done";
		});
		expect(result).toBe("done");
		expect(uncaught).toEqual([]);
		expect(await readdir(directory)).toEqual([expect.stringMatching(/\.lock$/)]);
	} finally {
		process.removeAllListeners("uncaughtException");
		for (const listener of listeners) process.on("uncaughtException", listener);
	}
});
