import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createAllTools, createMutationCoordinator, withFileMutationQueue } from "../../../src/tools/index.ts";
import { filesystem } from "./fixtures.ts";

describe("file mutation queue", () => {
	const root = filesystem();
	const { local } = createMutationCoordinator();

	it("serializes an extension mutation and a default tool on the same file", async () => {
		const path = join(root(), "note");
		await writeFile(path, "initial");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const extension = withFileMutationQueue(path, async () => {
			started.resolve();
			await release.promise;
			await writeFile(path, "extension");
			return "extension done";
		});
		await started.promise;
		const tool = createAllTools(root()).write.execute("write", { path, content: "tool" });
		try {
			await expect(Promise.race([tool.then(() => "finished"), delay(100, "waiting", { ref: false })])).resolves.toBe(
				"waiting",
			);
			expect(await readFile(path, "utf8")).toBe("initial");
		} finally {
			release.resolve();
			await Promise.all([extension, tool]);
		}
		expect(await extension).toBe("extension done");
		expect(await readFile(path, "utf8")).toBe("tool");
	});

	async function serialized(first: string, second: string, separate: string) {
		const events: string[] = [];
		const release = Promise.withResolvers<void>();
		const locked = Promise.withResolvers<void>();
		const a = local(first, async () => {
			events.push("first starts");
			locked.resolve();
			await release.promise;
			events.push("first ends");
		});
		await locked.promise;
		const b = local(second, async () => {
			events.push("second starts");
		});
		try {
			await local(separate, async () => {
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
			local(first, async () => {
				throw new Error("first failed");
			}),
		).rejects.toThrow("first failed");
		await expect(local(second, async () => "available")).resolves.toBe("available");
	});
});

it("Cancelling a queued mutation settles it while its predecessor still owns the lane", async () => {
	const { remote } = createMutationCoordinator();
	const adapter = {};
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const controller = new AbortController();
	const first = remote(adapter, "file", async () => {
		started.resolve();
		await release.promise;
	});
	await started.promise;
	const cancelled = remote(
		adapter,
		"file",
		async () => {
			throw new Error("The cancelled mutation must never run");
		},
		controller.signal,
	);
	let laterStarted = false;
	const later = remote(adapter, "file", async () => {
		laterStarted = true;
	});
	controller.abort();
	try {
		await expect(cancelled).rejects.toThrow("Operation aborted");
		expect(laterStarted).toBe(false);
	} finally {
		release.resolve();
		await Promise.all([first, later]);
	}
	expect(laterStarted).toBe(true);
});

it("Independent remote adapters can write the same pathname concurrently", async () => {
	const { remote } = createMutationCoordinator();
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const first = remote({}, "file", async () => {
		started.resolve();
		await release.promise;
	});
	await started.promise;
	try {
		await expect(remote({}, "file", async () => "independent")).resolves.toBe("independent");
	} finally {
		release.resolve();
		await first;
	}
});
