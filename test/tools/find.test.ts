import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { createFindTool, createFindToolDefinition, relativizeFindResultPath } from "../../src/tools/find.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("find", () => {
	const root = filesystem();

	it("keeps pi's schema, count notices and empty result text", async () => {
		const tool = createFindToolDefinition(root());
		expect(tool).toMatchObject({
			name: "find",
			label: "find",
			parameters: { required: ["pattern"], properties: { limit: { type: "number" } } },
		});
		for (const name of ["a.ts", "b.ts"]) await writeFile(join(root(), name), "");
		await expect(tool.execute("1", { pattern: "*.ts", limit: 1.9 })).resolves.toEqual({
			content: [{ type: "text", text: "a.ts\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]" }],
			details: { resultLimitReached: 1 },
		});
		await expect(tool.execute("2", { pattern: "*.js" })).resolves.toEqual({
			content: [{ type: "text", text: "No files found matching pattern" }],
			details: undefined,
		});
		await expect(createFindTool(root()).execute("3", { path: "missing", pattern: "*" })).rejects.toThrow(
			"Path not found",
		);
	});

	it.skipIf(process.platform === "win32")(
		"TOOL-04 preserves spaces, newlines and leading whitespace in filenames",
		async () => {
			const names = [" a file.txt", "b\nline.txt", "c.txt "];
			for (const name of names) await writeFile(join(root(), name), "");
			await expect(createFindTool(root()).execute("1", { pattern: "*" })).resolves.toEqual({
				content: [{ type: "text", text: names.join("\n") }],
				details: undefined,
			});
			expect(relativizeFindResultPath("C:\\root\\dir\\", "C:\\root", win32)).toBe("dir/");
		},
	);

	it("TOOL-13 walks nested and inherited gitignore rules without fd or symlink traversal", async () => {
		const base = root();
		await mkdir(join(base, ".git"));
		await mkdir(join(base, "src"));
		await mkdir(join(base, "src", "deep"));
		await mkdir(join(base, "src", "deep", ".git"));
		await symlink(join(base, "src"), join(base, "src", "deep", "cycle"), "junction");
		await writeFile(join(base, ".gitignore"), "*.txt\n");
		await writeFile(join(base, "src", ".gitignore"), "!keep.txt\n");
		for (const name of ["src/keep.txt", "src/skip.txt", "src/deep/keep.txt", "src/deep/.git/repo.txt"]) {
			await writeFile(join(base, name), "");
		}
		const tool = createFindTool(base);
		await expect(tool.execute("1", { pattern: "src/**/*.txt" })).resolves.toMatchObject({
			content: [{ type: "text", text: "src/deep/keep.txt\nsrc/keep.txt" }],
		});
		await writeFile(join(base, ".gitignore"), "src/*.bak\n*.txt\n");
		await writeFile(join(base, "src", "test.bak"), "");
		await expect(tool.execute("2", { pattern: "*.bak", path: "src" })).resolves.toMatchObject({
			content: [{ type: "text", text: "No files found matching pattern" }],
		});
	});

	it("uses injected operations and notices abort after the delegated glob", async () => {
		await writeFile(join(root(), "note"), "");
		const controller = new AbortController();
		const tool = createFindTool(root(), {
			operations: {
				exists: async (path) => path === root(),
				glob: (pattern, cwd, options) => {
					expect({ pattern, cwd, options }).toEqual({
						pattern: "*",
						cwd: root(),
						options: { ignore: ["**/node_modules/**", "**/.git/**"], limit: 2 },
					});
					controller.abort();
					return [join(root(), "note")];
				},
			},
		});
		await expect(tool.execute("1", { pattern: "*", limit: 1 }, controller.signal)).rejects.toThrow("Operation aborted");
	});

	it("truncates by bytes when the path names alone exceed the output cap", async () => {
		const names = Array.from({ length: 215 }, (value, index) => `${String(index).padStart(3, "0")}-${"x".repeat(240)}`);
		await Promise.all(names.map((name) => writeFile(join(root(), name), "")));
		const result = await createFindTool(root()).execute("1", { pattern: "*" });
		expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/\[50\.0KB limit reached\]$/) });
		expect(result.details?.truncation).toMatchObject({ truncatedBy: "bytes", totalLines: 215 });
	});
});
