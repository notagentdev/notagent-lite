import { chmod, mkdir, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localExists } from "../../src/tools/fs/paths.ts";
import { createLsTool, createLsToolDefinition } from "../../src/tools/ls.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("ls", () => {
	const root = filesystem();

	it("keeps pi's schema, sorted format, dotfiles, suffixes and entry limit", async () => {
		const tool = createLsToolDefinition(root());
		expect(tool).toMatchObject({
			name: "ls",
			label: "ls",
			parameters: { properties: { path: { type: "string" }, limit: { type: "number" } } },
		});
		await expect(tool.execute("1", {})).resolves.toEqual({
			content: [{ type: "text", text: "(empty directory)" }],
			details: undefined,
		});
		await mkdir(join(root(), "A"));
		await symlink(join(root(), "A"), join(root(), "link"), "junction");
		for (const name of ["z", ".hint", ".gitignore"]) await writeFile(join(root(), name), "z");
		await expect(tool.execute("2", { limit: 4 })).resolves.toEqual({
			content: [
				{ type: "text", text: ".gitignore\n.hint\nA/\nlink/\n\n[4 entries limit reached. Use limit=8 for more]" },
			],
			details: { entryLimitReached: 4 },
		});
		await expect(tool.execute("3", { path: "z" })).rejects.toThrow("Not a directory");
	});

	it.skipIf(process.platform === "win32")("lists links whose target cannot be read", async () => {
		await writeFile(join(root(), "file"), "x");
		await symlink(join(root(), "file", "child"), join(root(), "broken"));
		await mkdir(join(root(), "locked", "inner"), { recursive: true });
		await symlink(join(root(), "locked", "inner"), join(root(), "denied"));
		await chmod(join(root(), "locked"), 0);
		try {
			await expect(createLsToolDefinition(root()).execute("1", {})).resolves.toMatchObject({
				content: [{ text: "broken\ndenied\nfile\nlocked/" }],
			});
		} finally {
			await chmod(join(root(), "locked"), 0o700);
		}
	});

	it("TOOL-11 selects the alphabetical prefix of a large directory and truncates long names by bytes", async () => {
		for (let start = 0; start < 800; start += 100) {
			await Promise.all(
				Array.from({ length: 100 }, (value, index) => {
					const name = `${String(799 - start - index).padStart(3, "0")}-${"x".repeat(230)}`;
					return writeFile(join(root(), name), "");
				}),
			);
		}
		const tool = createLsTool(root());
		const small = await tool.execute("1", { limit: 3 });
		const text = small.content[0];
		expect(text).toMatchObject({ text: expect.stringMatching(/^000-.*\n001-.*\n002-/) });
		const large = await tool.execute("2", {});
		expect(large.details).toMatchObject({
			entryLimitReached: 500,
			truncation: { totalLines: 500, truncatedBy: "bytes" },
		});
	});

	it("TOOL-11 stops metadata reads when enumeration is aborted", async () => {
		await writeFile(join(root(), "note"), "");
		const controller = new AbortController();
		const lookedUp: string[] = [];
		const tool = createLsTool(root(), {
			operations: {
				exists: localExists,
				async stat(path) {
					lookedUp.push(path);
					return stat(path);
				},
				async readdir(path) {
					const entries = await readdir(path);
					controller.abort();
					return entries;
				},
			},
		});
		await expect(tool.execute("1", {}, controller.signal)).rejects.toThrow("Operation aborted");
		expect(lookedUp).toEqual([root()]);
		await expect(createLsTool(root()).execute("2", {}, controller.signal)).rejects.toThrow("Operation aborted");
	});
});
