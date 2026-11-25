import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withFileMutationQueue } from "../../../src/tools/fs/mutation.ts";
import { filesystem } from "./fixtures.ts";

describe("file mutation queue", () => {
	const root = filesystem();

	async function serialized(first: string, second: string, separate: string) {
		const events: string[] = [];
		const release = Promise.withResolvers<void>();
		const locked = Promise.withResolvers<void>();
		const a = withFileMutationQueue(first, async () => {
			events.push("first starts");
			locked.resolve();
			await release.promise;
			events.push("first ends");
		});
		await locked.promise;
		const b = withFileMutationQueue(second, async () => {
			events.push("second starts");
		});
		try {
			await withFileMutationQueue(separate, async () => {
				events.push("unrelated starts");
			});
			expect(events).toEqual(["first starts", "unrelated starts"]);
		} finally {
			release.resolve();
		}
		await Promise.all([a, b]);
		expect(events).toEqual(["first starts", "unrelated starts", "first ends", "second starts"]);
	}

	it("TOOL-03 serializes new files reached through a symlinked deepest existing parent", async () => {
		const target = join(root(), "real");
		const alias = join(root(), "alias");
		await mkdir(target);
		await symlink(target, alias, "junction");
		await serialized(join(target, "new", "note"), join(alias, "new", "note"), join(target, "other"));
	});

	it("TOOL-03 serializes existing hard-link aliases and releases a failed lane", async () => {
		const first = join(root(), "first");
		const second = join(root(), "second");
		await writeFile(first, "initial");
		await link(first, second);
		await serialized(first, second, join(root(), "other"));
		await expect(
			withFileMutationQueue(first, async () => {
				throw new Error("first failed");
			}),
		).rejects.toThrow("first failed");
		await expect(withFileMutationQueue(second, async () => "available")).resolves.toBe("available");
	});
});
