import { chmod, link, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createEditTool } from "../../src/tools/edit.ts";
import { createWriteTool, createWriteToolDefinition } from "../../src/tools/write.ts";
import { posixOnly } from "../platform.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("write", () => {
	const root = filesystem();

	it("Writing a new NBSP filename preserves an existing ASCII twin", async () => {
		const dir = root();
		await writeFile(join(dir, "report a"), "original");
		await createWriteTool(dir).execute("1", { path: "report\u00a0a", content: "new" });
		expect(await readFile(join(dir, "report a"), "utf8")).toBe("original");
		expect(await readFile(join(dir, "report\u00a0a"), "utf8")).toBe("new");
	});

	it("refuses to replace a read-only file, like edit", async () => {
		const dir = root();
		const file = join(dir, "locked");
		await writeFile(file, "original");
		await chmod(file, 0o444);
		await expect(createWriteTool(dir).execute("1", { path: "locked", content: "new" })).rejects.toThrow(
			/locked.*(EACCES|EPERM)/s,
		);
		expect(await readFile(file, "utf8")).toBe("original");
		await chmod(file, 0o644);
	});

	it("keeps the other names of a file with hard links, like edit", async () => {
		const dir = root();
		await writeFile(join(dir, "one"), "a long original");
		await link(join(dir, "one"), join(dir, "two"));
		await createWriteTool(dir).execute("1", { path: "one", content: "short" });
		expect(await readFile(join(dir, "two"), "utf8")).toBe("short");
		await createEditTool(dir).execute("2", { path: "two", edits: [{ oldText: "short", newText: "changed" }] });
		expect(await readFile(join(dir, "one"), "utf8")).toBe("changed");
		expect((await readdir(dir)).sort()).toEqual(["one", "two"]);
	});

	it("keeps a leading @ in the name of a new file", async () => {
		const dir = root();
		await mkdir(join(dir, "types"));
		await writeFile(join(dir, "types", "a.d.ts"), "original");
		await createWriteTool(dir).execute("1", { path: "@types/a.d.ts", content: "new" });
		expect(await readFile(join(dir, "types", "a.d.ts"), "utf8")).toBe("original");
		expect(await readFile(join(dir, "@types", "a.d.ts"), "utf8")).toBe("new");
	});

	it("Cancelling a queued write settles before the active write finishes", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool = createWriteTool(root(), {
			operations: {
				mkdir: async () => undefined,
				async writeFile(path, content) {
					expect(content).toBe("first");
					started.resolve();
					await release.promise;
				},
			},
		});
		const first = tool.execute("1", { path: "note", content: "first" });
		await started.promise;
		const controller = new AbortController();
		const second = tool.execute("2", { path: "note", content: "cancelled" }, controller.signal);
		const settled = second.catch((error: unknown) => error);
		await delay(0);
		controller.abort();
		try {
			await expect(Promise.race([settled, delay(300, "blocked", { ref: false })])).resolves.toEqual(
				new Error("Operation aborted"),
			);
		} finally {
			release.resolve();
			await Promise.all([first, settled]);
		}
	});

	it("Independent remote adapters can write the same pathname concurrently", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const slow = createWriteTool(root(), {
			operations: {
				mkdir: async () => undefined,
				async writeFile() {
					started.resolve();
					await release.promise;
				},
			},
		});
		const fast = createWriteTool(root(), {
			operations: { mkdir: async () => undefined, writeFile: async () => undefined },
		});
		const first = slow.execute("1", { path: "note", content: "first" });
		await started.promise;
		const second = fast.execute("2", { path: "note", content: "second" });
		try {
			await expect(Promise.race([second.then(() => "finished"), delay(300, "blocked", { ref: false })])).resolves.toBe(
				"finished",
			);
		} finally {
			release.resolve();
			await Promise.all([first, second]);
		}
	});

	it("keeps pi's schema, prompt and success format while creating parents", async () => {
		const def = createWriteToolDefinition(root());
		expect(def).toMatchObject({
			name: "write",
			label: "write",
			constrainedSampling: { type: "json_schema", strict: "prefer" },
			parameters: {
				required: ["path", "content"],
				properties: { path: { type: "string" }, content: { type: "string" } },
			},
		});
		const path = join("new", "nested", "note");
		await expect(def.execute("1", { path, content: "value" })).resolves.toEqual({
			content: [{ type: "text", text: `Successfully wrote to ${path}` }],
			details: undefined,
		});
		expect(await readFile(join(root(), path), "utf8")).toBe("value");
	});

	posixOnly("requires POSIX chmod bits and an unprivileged file symlink").test(
		"TOOL-02 atomically replaces a symlink target and preserves its mode",
		async () => {
			const path = join(root(), "note");
			await writeFile(path, "original");
			await chmod(path, 0o640);
			await symlink(path, join(root(), "alias"));
			const initial = await stat(path);
			await expect(
				createWriteTool(root()).execute("1", { path: "alias", content: "replacement" }),
			).resolves.toMatchObject({
				content: [{ type: "text", text: "Successfully wrote to alias" }],
			});
			const replaced = await stat(path);
			expect(replaced.ino).not.toBe(initial.ino);
			expect(replaced.mode & 0o777).toBe(0o640);
			expect(await readFile(join(root(), "alias"), "utf8")).toBe("replacement");
			expect((await readdir(root())).sort()).toEqual(["alias", "note"]);
		},
	);

	it("honours abort before starting and after remote parent creation", async () => {
		const controller = new AbortController();
		const tool = createWriteTool(root(), {
			operations: {
				async mkdir(path) {
					await mkdir(path, { recursive: true });
					controller.abort();
				},
				writeFile,
			},
		});
		await expect(
			tool.execute("1", { path: join("nested", "note"), content: "value" }, controller.signal),
		).rejects.toThrow("Operation aborted");
		expect(await readdir(join(root(), "nested"))).toEqual([]);
		await expect(
			createWriteTool(root()).execute("2", { path: "never", content: "value" }, controller.signal),
		).rejects.toThrow("Operation aborted");
		expect(await readdir(root())).toEqual(["nested"]);
	});

	it("TOOL-02 reports a fulfilled remote write as committed when it aborts immediately after writing", async () => {
		const controller = new AbortController();
		const tool = createWriteTool(root(), {
			operations: {
				mkdir: async (path) => {
					await mkdir(path, { recursive: true });
				},
				writeFile: async (path, text) => {
					await writeFile(path, text);
					controller.abort();
				},
			},
		});
		await expect(tool.execute("1", { path: "note", content: "value" }, controller.signal)).resolves.toMatchObject({
			details: undefined,
		});
		expect(await readFile(join(root(), "note"), "utf8")).toBe("value");
	});
});
