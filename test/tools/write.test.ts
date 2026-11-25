import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWriteTool, createWriteToolDefinition } from "../../src/tools/write.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("write", () => {
	const root = filesystem();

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

	it.skipIf(process.platform === "win32")(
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
