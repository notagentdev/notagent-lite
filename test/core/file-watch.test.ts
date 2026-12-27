import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FileWatch } from "../../src/core/file-watch.ts";

async function watched(...segments: string[]) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "nal-watch-")));
	const path = join(root, ...segments);
	const seen: string[] = [];
	const errors: unknown[] = [];
	const watch = new FileWatch(
		(changed, kind) => seen.push(`${kind} ${changed === path ? "file" : changed}`),
		(error) => errors.push(error),
	);
	onTestFinished(async () => {
		watch.close();
		await rm(root, { recursive: true, force: true });
	});
	await watch.set([path]);
	return { root, path, seen, errors };
}

it("reports a file in a directory that did not exist when the watch began", async () => {
	const { root, path, seen, errors } = await watched("a", "b", "hooks.json");
	await mkdir(join(root, "a", "b"), { recursive: true });
	await writeFile(path, "1");
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file"]);
	await writeFile(path, "changed");
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file", "change file"]);
	expect(errors).toEqual([]);
});

it("follows a directory that is replaced at once", async () => {
	const { root, path, seen, errors } = await watched("a", "hooks.json");
	await mkdir(join(root, "a"));
	await writeFile(path, "1");
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file"]);
	await rm(join(root, "a"), { recursive: true });
	await mkdir(join(root, "a"));
	await writeFile(path, "second");
	await expect.poll(() => seen.length, { timeout: 5_000 }).toBeGreaterThan(1);
	// On a slow machine the removal is seen as a step of its own.
	await expect.poll(() => seen.at(-1), { timeout: 5_000 }).not.toBe("unlink file");
	const before = seen.length;
	await writeFile(path, "the third");
	await expect.poll(() => seen.slice(before), { timeout: 5_000 }).toEqual(["change file"]);
	expect(errors).toEqual([]);
});

it("follows a directory that is removed and created again", async () => {
	const { root, path, seen, errors } = await watched("a", "hooks.json");
	await mkdir(join(root, "a"));
	await writeFile(path, "1");
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file"]);
	await rm(join(root, "a"), { recursive: true });
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file", "unlink file"]);
	await mkdir(join(root, "a"));
	await writeFile(path, "2");
	await expect.poll(() => seen, { timeout: 5_000 }).toEqual(["add file", "unlink file", "add file"]);
	expect(errors).toEqual([]);
});
