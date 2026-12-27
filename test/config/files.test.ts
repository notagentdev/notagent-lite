import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withFileLock } from "../../src/config/index.ts";
import { writeFileAtomic } from "../../src/fs/index.ts";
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
		const result = run(async () => {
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
		await expect(result).rejects.toMatchObject({ code: "ECOMPROMISED" });
		expect(uncaught).toEqual([]);
		expect(await readdir(directory)).toEqual([expect.stringMatching(/\.lock$/)]);
	} finally {
		process.removeAllListeners("uncaughtException");
		for (const listener of listeners) process.on("uncaughtException", listener);
	}
});

it("checks ownership before publishing, even before a heartbeat detects a takeover", async () => {
	const target = join(directory, "settings.json");
	const path = `${target}.lock`;
	await writeFile(target, "original");
	await expect(
		withFileLock(target, async (beforeRename) => {
			await rm(path, { recursive: true });
			await mkdir(path);
			await writeFile(target, "new owner");
			await writeFileAtomic(target, "old owner", { beforeRename });
		}),
	).rejects.toMatchObject({ code: "ECOMPROMISED" });
	expect(await readFile(target, "utf8")).toBe("new owner");
	expect((await readdir(directory)).sort()).toEqual(["settings.json", "settings.json.lock"]);
});

it("releases the original lock and keeps a task error intact", async () => {
	const target = join(directory, "settings.json");
	const failure = new Error("could not save");
	await expect(
		withFileLock(target, async () => {
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(await readdir(directory)).toEqual([]);
});
