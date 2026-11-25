import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFileAtomic, writeFileAtomic } from "../../src/fs/index.ts";
import { posixOnly } from "../platform.ts";

const filesystem = vi.hoisted(() => ({
	link: vi.fn<typeof import("node:fs/promises").link>(),
	rm: vi.fn<typeof import("node:fs/promises").rm>(),
	open: vi.fn<typeof import("node:fs/promises").open>(),
	rename: vi.fn<typeof import("node:fs/promises").rename>(),
}));
vi.mock(import("node:fs/promises"), async (original) => {
	const actual = await original();
	return {
		...actual,
		link: filesystem.link.mockImplementation(actual.link),
		rm: filesystem.rm.mockImplementation(actual.rm),
		open: filesystem.open.mockImplementation(actual.open),
		rename: filesystem.rename,
	};
});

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

posixOnly("requires POSIX permission modes from chmod and stat").test(
	"preserves the existing mode and honours an explicit private mode",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-mode-"));
		try {
			const path = join(dir, "note");
			const { rename } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
			filesystem.rename.mockImplementation(rename);
			await writeFile(path, "original");
			await chmod(path, 0o770);

			await writeFileAtomic(path, "replacement", { preserveMode: true });
			expect((await stat(path)).mode & 0o777).toBe(0o770);

			await writeFileAtomic(path, "private replacement", { preserveMode: true, mode: 0o600 });
			expect((await stat(path)).mode & 0o777).toBe(0o600);
			expect(await readFile(path, "utf8")).toBe("private replacement");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

it("cleans up the temporary file when cancelled after flushing and before rename", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-cancel-"));
	try {
		const path = join(dir, "note");
		const controller = new AbortController();
		const { open } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		await writeFile(path, "original");
		filesystem.open.mockImplementationOnce(async (...args) => {
			const handle = await open(...args);
			const flush = handle.sync.bind(handle);
			vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
				await flush();
				controller.abort(new Error("cancelled before publication"));
			});
			return handle;
		});

		await expect(writeFileAtomic(path, "replacement", { signal: controller.signal })).rejects.toThrow(
			"cancelled before publication",
		);
		expect(filesystem.rename).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["note"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("reports success when cancellation arrives after rename commits", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-commit-"));
	try {
		const path = join(dir, "note");
		const controller = new AbortController();
		const { rename } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		await writeFile(path, "original");
		filesystem.rename.mockImplementationOnce(async (temporary, destination) => {
			await rename(temporary, destination);
			controller.abort(new Error("cancelled after publication"));
		});

		await expect(writeFileAtomic(path, "replacement", { signal: controller.signal })).resolves.toBeUndefined();
		expect(controller.signal.aborted).toBe(true);
		expect(await readFile(path, "utf8")).toBe("replacement");
		expect(await readdir(dir)).toEqual(["note"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("A successful exclusive publication stays committed when temporary-name cleanup fails", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-exclusive-cleanup-"));
	try {
		const path = join(dir, "auth.json");
		const cleanupError = new Error("temp cleanup denied");
		filesystem.rm.mockRejectedValueOnce(cleanupError);
		await expect(createFileAtomic(path, "published", {})).resolves.toEqual({ created: true, cleanupError });
		expect(await readFile(path, "utf8")).toBe("published");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("falls back to exclusive open when the filesystem cannot create hard links", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-exclusive-fallback-"));
	try {
		const path = join(dir, "auth.json");
		const unsupported = Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
		filesystem.link.mockRejectedValueOnce(unsupported).mockRejectedValueOnce(unsupported);
		await expect(createFileAtomic(path, "published", { mode: 0o600 })).resolves.toEqual({ created: true });
		await expect(createFileAtomic(path, "must not overwrite", {})).resolves.toEqual({ created: false });
		expect(await readFile(path, "utf8")).toBe("published");
		expect(await readdir(dir)).toEqual(["auth.json"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("retries transient replacement failures and commits the same temporary file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-retry-"));
	try {
		const path = join(dir, "settings.json");
		await writeFile(path, "original");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		const rename = vi
			.fn<typeof actual.rename>()
			.mockRejectedValueOnce(Object.assign(new Error("first lock"), { code: "EPERM" }))
			.mockRejectedValueOnce(Object.assign(new Error("second lock"), { code: "EBUSY" }))
			.mockImplementation(actual.rename);
		const wait = vi.fn(async (milliseconds: number) => {
			expect(milliseconds).toBeGreaterThan(0);
			expect(await readFile(path, "utf8")).toBe("original");
		});

		await writeFileAtomic(path, "replacement", {}, { rename, wait });
		expect(rename.mock.calls).toEqual(Array.from({ length: 3 }, () => rename.mock.calls[0]));
		expect(wait.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([25, 50]);
		expect(await readFile(path, "utf8")).toBe("replacement");
		expect(await readdir(dir)).toEqual(["settings.json"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"cleans up after replacement retries are exhausted or cancelled (cancelled: %s)",
	async (cancel) => {
		const dir = await mkdtemp(join(tmpdir(), "bpi-atomic-exhausted-"));
		try {
			const path = join(dir, "settings.json");
			await writeFile(path, "original");
			const firstError = Object.assign(new Error("first access denial"), { code: "EACCES" });
			const rename = vi
				.fn<typeof import("node:fs/promises").rename>()
				.mockRejectedValueOnce(firstError)
				.mockRejectedValue(Object.assign(new Error("subsequent access denial"), { code: "EACCES" }));
			const controller = new AbortController();
			const cancelled = new Error("cancelled during backoff");
			const wait = vi.fn(async (milliseconds: number, signal?: AbortSignal) => {
				expect(milliseconds).toBeGreaterThan(0);
				expect(signal).toBe(controller.signal);
				if (cancel) controller.abort(cancelled);
			});

			await expect(writeFileAtomic(path, "replacement", { signal: controller.signal }, { rename, wait })).rejects.toBe(
				cancel ? cancelled : firstError,
			);
			expect(rename).toHaveBeenCalledTimes(cancel ? 1 : 6);
			expect(await readFile(path, "utf8")).toBe("original");
			expect(await readdir(dir)).toEqual(["settings.json"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);
