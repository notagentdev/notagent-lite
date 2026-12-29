import { writeFileSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import { createEditTool, createEditToolDefinition } from "../../src/tools/edit.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("edit", () => {
	const root = filesystem();

	it("keeps a concurrent save made after reading, even when both versions have the same size", async () => {
		const path = join(root(), "note");
		await writeFile(path, "old\ntwo");
		// The edit is evaluated on the original buffer. Save another line at that point.
		const edit = {
			oldText: "old",
			get newText() {
				writeFileSync(path, "old\nsix");
				return "new";
			},
		};
		const tool = createEditTool(root());
		await expect(tool.execute("1", { path, edits: [edit] })).rejects.toThrow("File changed during edit");
		expect(await readFile(path, "utf8")).toBe("old\nsix");
		await tool.execute("2", { path, edits: [{ oldText: "old", newText: "new" }] });
		expect(await readFile(path, "utf8")).toBe("new\nsix");
	});

	it("A fuzzy anchor inside a ligature expansion is refused without changing the file", async () => {
		const path = join(root(), "note");
		await writeFile(path, "pre ﬃ post");
		const tool = createEditTool(root());
		await expect(tool.execute("1", { path, edits: [{ oldText: "fi", newText: "X" }] })).rejects.toThrow(
			"whole characters",
		);
		expect(await readFile(path, "utf8")).toBe("pre ﬃ post");
		await expect(tool.execute("2", { path, edits: [{ oldText: "ffi", newText: "X" }] })).resolves.toBeDefined();
		expect(await readFile(path, "utf8")).toBe("pre X post");
	});

	it("matches blanks that the file lacks only at the end of a line", async () => {
		const path = join(root(), "note");
		const tool = createEditTool(root());
		await writeFile(path, "let a = 10;\nlet a = 1\n");
		await tool.execute("1", { path, edits: [{ oldText: "let a = 1 ", newText: "let b = 2" }] });
		expect(await readFile(path, "utf8")).toBe("let a = 10;\nlet b = 2\n");
		await expect(
			tool.execute("2", { path, edits: [{ oldText: "let a = 1 ", newText: "let b = 2 " }] }),
		).rejects.toThrow("Could not find");
		await writeFile(path, "say\u00a0“hi” now");
		await tool.execute("3", { path, edits: [{ oldText: 'say "hi" ', newText: "say bye " }] });
		expect(await readFile(path, "utf8")).toBe("say bye now");
	});

	it("keeps pi's edit schema, legacy argument normalization, display diff and unified patch", async () => {
		const tool = createEditToolDefinition(root());
		expect(tool).toMatchObject({
			name: "edit",
			label: "edit",
			constrainedSampling: { type: "json_schema", strict: "prefer" },
			parameters: {
				required: ["path", "edits"],
				properties: { edits: { type: "array", items: { required: ["oldText", "newText"] } } },
			},
		});
		const oldText = "one\ntwo\nthree\n";
		await writeFile(join(root(), "note"), oldText);
		const args = tool.prepareArguments?.({ path: "note", edits: '{"oldText":"two","newText":"TWO"}' });
		expect(args).toEqual({ path: "note", edits: [{ oldText: "two", newText: "TWO" }] });
		if (!args) throw new Error("Edit argument preparation is missing");
		const result = await tool.execute("1", args);
		expect(result.content).toEqual([{ type: "text", text: "Successfully replaced 1 block(s) in note." }]);
		expect(result.details).toMatchObject({ diff: " 1 one\n-2 two\n+2 TWO\n 3 three", firstChangedLine: 2 });
		expect(applyPatch(oldText, result.details?.patch ?? "")).toBe("one\nTWO\nthree\n");
		expect(tool.prepareArguments?.({ path: "note", oldText: "a", newText: "b" })).toEqual({
			path: "note",
			edits: [{ oldText: "a", newText: "b" }],
		});
	});

	it("TOOL-01 counts overlapping occurrences of aa in aaa", async () => {
		await writeFile(join(root(), "note"), "aaa");
		await expect(
			createEditTool(root()).execute("1", { path: "note", edits: [{ oldText: "aa", newText: "b" }] }),
		).rejects.toThrow("Found 2 occurrences");
		expect(await readFile(join(root(), "note"), "utf8")).toBe("aaa");
	});

	it("TOOL-01 leaves an exact anchor unique when another edit requires fuzzy matching", async () => {
		await writeFile(join(root(), "note"), "it's exact\nit’s exact\nKeep — Replace ‘this’\n");
		const result = await createEditTool(root()).execute("1", {
			path: "note",
			edits: [
				{ oldText: "it's exact", newText: "first" },
				{ oldText: "'this'", newText: "'that'" },
			],
		});
		expect(result.details?.firstChangedLine).toBe(1);
		expect(await readFile(join(root(), "note"), "utf8")).toBe("first\nit’s exact\nKeep — Replace 'that'\n");
	});

	it("rejects overlaps and matches every edit against the original snapshot", async () => {
		await writeFile(join(root(), "note"), "abc old");
		const tool = createEditTool(root());
		await expect(
			tool.execute("1", {
				path: "note",
				edits: [
					{ oldText: "ab", newText: "X" },
					{ oldText: "bc", newText: "Y" },
				],
			}),
		).rejects.toThrow("overlap");
		await expect(
			tool.execute("2", {
				path: "note",
				edits: [
					{ oldText: "abc", newText: "XYZ" },
					{ oldText: "XYZ", newText: "Y" },
				],
			}),
		).rejects.toThrow("Could not find edits[1]");
		expect(await readFile(join(root(), "note"), "utf8")).toBe("abc old");
	});

	it("preserves BOM and mixed line endings while adapting inserted line breaks", async () => {
		const path = join(root(), "note");
		await writeFile(path, "\uFEFFone\r\ntwo\r\nthree\nlast");
		await createEditTool(root()).execute("1", {
			path: "note",
			edits: [{ oldText: "two\r\n", newText: "new\nnewer\n" }],
		});
		expect(await readFile(path, "utf8")).toBe("\uFEFFone\r\nnew\r\nnewer\r\nthree\nlast");
	});

	it("TOOL-14 refuses invalid UTF-8 without changing the bytes", async () => {
		const path = join(root(), "note");
		const bytes = Buffer.from([0x61, 0xc3, 0x28]);
		await writeFile(path, bytes);
		await expect(
			createEditTool(root()).execute("1", { path: "note", edits: [{ oldText: "a", newText: "b" }] }),
		).rejects.toThrow("File is not valid UTF-8");
		expect(await readFile(path)).toEqual(bytes);
	});

	it("honours abort before the write and reports success after a remote commit", async () => {
		const path = join(root(), "note");
		await writeFile(path, "first");
		const abortRead = new AbortController();
		const input = { path: "note", edits: [{ oldText: "first", newText: "second" }] };
		const reading = createEditTool(root(), {
			operations: {
				access,
				writeFile,
				async readFile(path) {
					const bytes = await readFile(path);
					abortRead.abort();
					return bytes;
				},
			},
		});
		await expect(reading.execute("1", input, abortRead.signal)).rejects.toThrow("Operation aborted");
		expect(await readFile(path, "utf8")).toBe("first");
		const abortWrite = new AbortController();
		const writing = createEditTool(root(), {
			operations: {
				access,
				readFile,
				async writeFile(path, content) {
					await writeFile(path, content);
					abortWrite.abort();
				},
			},
		});
		await expect(writing.execute("2", input, abortWrite.signal)).resolves.toMatchObject({
			content: [{ type: "text", text: "Successfully replaced 1 block(s) in note." }],
		});
		expect(await readFile(path, "utf8")).toBe("second");
	});
});
