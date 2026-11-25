import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFileAtomic, writeFileAtomic } from "../../src/fs/index.ts";

const filesystem = vi.hoisted(() => ({ rename: vi.fn<typeof import("node:fs/promises").rename>() }));
vi.mock(import("node:fs/promises"), async (original) => ({ ...(await original()), rename: filesystem.rename }));

afterEach(() => filesystem.rename.mockReset());

it("leaves the old file intact when replacement fails after writing and flushing the temporary file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-"));
	try {
		const path = join(dir, "settings.json");
		await writeFile(path, "original");
		filesystem.rename.mockImplementationOnce(async (temporary, destination) => {
			expect(await readFile(temporary, "utf8")).toBe("replacement");
			expect(await readFile(destination, "utf8")).toBe("original");
			throw new Error("injected failure before rename");
		});
		await expect(writeFileAtomic(path, "replacement")).rejects.toThrow("injected failure");
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["settings.json"]);

		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		filesystem.rename.mockImplementationOnce(actual.rename);
		await writeFileAtomic(path, "replacement");
		expect(await readFile(path, "utf8")).toBe("replacement");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("publishes an initial file exclusively and preserves the first published content", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-exclusive-"));
	try {
		const path = join(dir, "auth.json");
		await createFileAtomic(path, "first", { mode: 0o600 });
		await createFileAtomic(path, "second", { mode: 0o600 });
		expect(await readFile(path, "utf8")).toBe("first");
		expect(await readdir(dir)).toEqual(["auth.json"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
