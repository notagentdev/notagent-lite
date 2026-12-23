import { chmod, mkdir, opendir, symlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFindTool, createFindToolDefinition, relativizeFindResultPath } from "../../src/tools/find.ts";
import { posixOnly } from "../platform.ts";
import { filesystem } from "./fs/fixtures.ts";

const filesystemCalls = vi.hoisted(() => ({ opendir: vi.fn<typeof opendir>() }));
vi.mock(import("node:fs/promises"), async (original) => {
	const actual = await original();
	return { ...actual, opendir: filesystemCalls.opendir.mockImplementation(actual.opendir) };
});
afterEach(() => vi.restoreAllMocks());

describe("find", () => {
	const root = filesystem();

	it("A one-result find avoids retaining all entries of a wide directory", async () => {
		for (let i = 0; i < 128; i++) await writeFile(join(root(), `item-${i}.txt`), "");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let reads = 0;
		filesystemCalls.opendir.mockImplementationOnce(async (path, options) => {
			const directory = await actual.opendir(path, options);
			const read = directory.read.bind(directory);
			vi.spyOn(directory, "read").mockImplementation(() => {
				reads++;
				return read();
			});
			return directory;
		});
		const result = await createFindTool(root()).execute("1", { pattern: "*.txt", limit: 1 });
		expect(result.structuredContent).toEqual({ paths: [expect.any(String)] });
		expect(result.details?.resultLimitReached).toBe(1);
		expect(reads).toBe(2);
	});

	posixOnly("requires a directory without read permission", process.getuid?.() !== 0).test(
		"skips an unreadable directory and says so",
		async () => {
			const locked = join(root(), "locked");
			await mkdir(locked);
			await writeFile(join(root(), "a.txt"), "");
			await chmod(locked, 0);
			try {
				const tool = createFindTool(root());
				const result = await tool.execute("1", { pattern: "*.txt" });
				expect(result.structuredContent).toEqual({ paths: ["a.txt"] });
				expect(result.content).toEqual([
					{ type: "text", text: "a.txt\n\n[Some files or directories could not be read and were skipped]" },
				]);
				await expect(tool.execute("2", { pattern: "*", path: "locked" })).rejects.toThrow("EACCES");
			} finally {
				await chmod(locked, 0o700);
			}
		},
	);

	posixOnly("requires a filename containing a newline, which Windows forbids").test(
		"Find distinguishes one newline-bearing name from two separate rows",
		async () => {
			await writeFile(join(root(), "part\nother"), "");
			const tool = createFindTool(root());
			const one = await tool.execute("1", { pattern: "*" });
			expect(one.content).toEqual([{ type: "text", text: "part\\nother" }]);
			expect(one.structuredContent).toEqual({ paths: ["part\nother"] });
			await writeFile(join(root(), "part"), "");
			await writeFile(join(root(), "other"), "");
			const all = await tool.execute("2", { pattern: "*" });
			expect(all.structuredContent).toMatchObject({ paths: expect.arrayContaining(["part\nother", "part", "other"]) });
		},
	);

	it("keeps pi's schema, count notices and empty result text", async () => {
		const tool = createFindToolDefinition(root());
		expect(tool).toMatchObject({
			name: "find",
			label: "find",
			parameters: { required: ["pattern"], properties: { limit: { type: "number" } } },
		});
		for (const name of ["a.ts", "b.ts"]) await writeFile(join(root(), name), "");
		const directory = await opendir(root());
		const first = (await directory.read())?.name;
		await directory.close();
		await expect(tool.execute("1", { pattern: "*.ts", limit: 1.9 })).resolves.toEqual({
			content: [
				{ type: "text", text: `${first}\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]` },
			],
			details: { resultLimitReached: 1 },
			structuredContent: { paths: [first] },
		});
		await expect(tool.execute("2", { pattern: "*.js" })).resolves.toEqual({
			content: [{ type: "text", text: "No files found matching pattern" }],
			details: undefined,
			structuredContent: { paths: [] },
		});
		await expect(createFindTool(root()).execute("3", { path: "missing", pattern: "*" })).rejects.toThrow(
			"Path not found",
		);
	});

	posixOnly("requires a newline and trailing space in filenames, which Windows cannot represent here").test(
		"TOOL-04 preserves spaces, newlines and leading whitespace in filenames",
		async () => {
			const names = [" a file.txt", "b\nline.txt", "c.txt "];
			for (const name of names) await writeFile(join(root(), name), "");
			await expect(createFindTool(root()).execute("1", { pattern: "*" })).resolves.toMatchObject({
				structuredContent: { paths: expect.arrayContaining(names) },
				content: [{ type: "text", text: expect.stringContaining("b\\nline.txt") }],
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
		const result = await tool.execute("1", { pattern: "src/**/*.txt" });
		expect(result.structuredContent).toEqual({ paths: expect.arrayContaining(["src/deep/keep.txt", "src/keep.txt"]) });
		expect(result.structuredContent).toMatchObject({ paths: [expect.any(String), expect.any(String)] });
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
		expect(result.details?.truncation).toMatchObject({ truncatedBy: "bytes", totalLines: Math.floor(51200 / 245) + 1 });
	});
});
