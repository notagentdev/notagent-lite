import { access, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { BYTE_OFFSET } from "../../src/tools/fs/read-text.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../src/tools/output/index.ts";
import { createReadTool, createReadToolDefinition } from "../../src/tools/read.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("read", () => {
	const root = filesystem();

	it("A zero-limit byte read never returns its input continuation", async () => {
		const path = join(root(), "note");
		await writeFile(path, "abc");
		await expect(createReadTool(root()).execute("1", { path, offset: BYTE_OFFSET + 1, limit: 0 })).rejects.toThrow(
			"limit must be an integer between 1 and",
		);
	});

	it("A valid page still reads when out-of-page bytes are invalid", async () => {
		const path = join(root(), "note");
		await writeFile(path, Buffer.concat([Buffer.from("abc\nvalid\n"), Buffer.from([0xff])]));
		const tool = createReadTool(root());
		await expect(tool.execute("1", { path, offset: 2, limit: 1 })).resolves.toMatchObject({
			structuredContent: expect.stringMatching(/^valid\n/),
		});
		await expect(tool.execute("2", { path, offset: BYTE_OFFSET + 4, limit: 1 })).resolves.toMatchObject({
			structuredContent: expect.stringMatching(/^valid\n/),
		});
		await expect(tool.execute("3", { path, offset: 3, limit: 1 })).rejects.toThrow("not valid UTF-8");
	});

	it("keeps pi's parameter and output schemas and returns structured text", async () => {
		const tool = createReadToolDefinition(root());
		expect(tool).toMatchObject({
			name: "read",
			label: "read",
			constrainedSampling: { type: "json_schema", strict: "prefer" },
			parameters: {
				required: ["path"],
				properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
			},
			outputSchema: { anyOf: [{ type: "string" }, { type: "object", required: ["type", "data", "mimeType", "note"] }] },
		});
		expect("renderResult" in tool).toBe(false);
		await writeFile(join(root(), "note"), "zero\r\none\r\ntwo");
		await expect(tool.execute("1", { path: "note", offset: 2, limit: 1 })).resolves.toEqual({
			content: [{ type: "text", text: "one\r\n\n[1 more lines in file. Use offset=3 to continue.]" }],
			details: undefined,
			structuredContent: "one\r\n\n[1 more lines in file. Use offset=3 to continue.]",
		});
		await expect(createReadTool(root()).execute("1", { path: "note", offset: 4 })).rejects.toThrow("3 lines total");
	});

	it("TOOL-04 reads the literal NBSP path beside an ASCII twin", async () => {
		await writeFile(join(root(), "a b"), "ascii");
		await writeFile(join(root(), "a\u00a0b"), "literal");
		const tool = createReadTool(root());
		await expect(tool.execute("1", { path: "a\u00a0b" })).resolves.toMatchObject({ structuredContent: "literal" });
		await expect(tool.execute("1", { path: "@a b" })).resolves.toMatchObject({ structuredContent: "ascii" });
	});

	it.each([0.25, -1, Infinity, 2 ** 32])(
		"TOOL-05 rejects invalid limits (%s) before opening the file",
		async (limit) => {
			await expect(createReadTool(root()).execute("1", { path: "missing", limit })).rejects.toThrow(
				"limit must be an integer",
			);
		},
	);

	it("TOOL-05 reads a limited preview without scanning a sparse file to EOF", async () => {
		const file = await open(join(root(), "large"), "w");
		try {
			await file.writeFile("line one\nline two\n");
			await file.truncate(4 * 1024 ** 3);
			// Keep unwritten sparse bytes outside the preview's read-ahead.
			await file.write(Buffer.alloc(128 * 1024, 65), 0, 128 * 1024, 18);
		} finally {
			await file.close();
		}
		await expect(createReadTool(root()).execute("1", { path: "large", limit: 1 })).resolves.toMatchObject({
			structuredContent: "line one\n\n[More lines in file. Use offset=2 to continue.]",
		});
	});

	it("TOOL-05 resumes overlong lines at a UTF-8 byte boundary using read", async () => {
		const text = `${"x".repeat(DEFAULT_MAX_BYTES - 1)}😀 tail\nafter`;
		await writeFile(join(root(), "long line"), text);
		const tool = createReadTool(root());
		const first = await tool.execute("1", { path: "long line" });
		const { structuredContent: page } = first;
		expect(typeof page).toBe("string");
		if (typeof page !== "string") throw new Error("Expected a text page");
		expect(page).toContain("Showing bytes 1-51199");
		expect(page).not.toMatch(/bash|powershell|sed/);
		expect(first.details?.truncation).toMatchObject({ firstLineExceedsLimit: true, outputBytes: 51199 });
		const next = await tool.execute("2", { path: "long line", offset: Number(/offset=(\d+)/.exec(page)?.[1]) });
		expect(next.structuredContent).toBe("😀 tail\nafter");
	});

	it("caps line counts on byte continuations and honors a smaller requested limit", async () => {
		const path = "rows";
		await writeFile(
			join(root(), path),
			`${"x".repeat(DEFAULT_MAX_BYTES + 1)}\n${"row\n".repeat(DEFAULT_MAX_LINES + 4)}`,
		);
		const tool = createReadTool(root());
		const first = await tool.execute("1", { path });
		const offset = Number(/offset=(\d+)/.exec(String(first.structuredContent))?.[1]);
		const next = await tool.execute("2", { path, offset });
		expect(next.details?.truncation).toMatchObject({ truncatedBy: "lines", outputLines: DEFAULT_MAX_LINES });
		const small = await tool.execute("3", { path, offset, limit: 1 });
		expect(small.details?.truncation?.content).toBe("x\n");
	});

	it("returns a line cap notice with pi's details and preserves BOM and CRLF", async () => {
		const text = `\uFEFF${"row\r\n".repeat(DEFAULT_MAX_LINES)}last`;
		await writeFile(join(root(), "rows"), text);
		const tool = createReadTool(root());
		const result = await tool.execute("1", { path: "rows" });
		expect(result.structuredContent).toContain("[Showing lines 1-2000 of 2001. Use offset=2001 to continue.]");
		expect(result.details?.truncation).toMatchObject({
			truncatedBy: "lines",
			outputLines: 2000,
			totalLines: 2001,
			totalBytes: Buffer.byteLength(text),
		});
		expect(result.details?.truncation?.content.startsWith("\uFEFFrow\r\n")).toBe(true);
		await expect(tool.execute("2", { path: "rows", offset: 2001 })).resolves.toMatchObject({
			structuredContent: "last",
		});
	});

	it("reads a source file with a form feed", async () => {
		await writeFile(join(root(), "old.c"), "int a;\n\f\nint b;\n");
		await expect(createReadTool(root()).execute("1", { path: "old.c" })).resolves.toMatchObject({
			content: [{ type: "text", text: "int a;\n\f\nint b;\n" }],
		});
	});

	it("rejects invalid UTF-8 and binary controls with a clear message", async () => {
		await writeFile(join(root(), "invalid"), Buffer.from([0x61, 0xff]));
		await writeFile(join(root(), "binary"), Buffer.from([0x61, 0x00]));
		for (const path of ["invalid", "binary"]) {
			await expect(createReadTool(root()).execute("1", { path })).rejects.toThrow("Cannot read binary file as text");
		}
	});

	it("converts and resizes a BMP and uses the inline image output shape", async () => {
		const bytes = Buffer.alloc(54 + 12 * 4, 0);
		bytes.write("BM");
		bytes.writeUInt32LE(bytes.length, 2);
		bytes.writeUInt32LE(54, 10);
		bytes.writeUInt32LE(40, 14);
		bytes.writeInt32LE(4, 18);
		bytes.writeInt32LE(4, 22);
		bytes.writeUInt16LE(1, 26);
		bytes.writeUInt16LE(24, 28);
		await writeFile(join(root(), "image"), bytes);
		const tool = createReadTool(root(), { resizeOptions: { maxWidth: 2, maxHeight: 2 } });
		const result = await tool.execute("1", { path: "image" });
		expect(result.structuredContent).toMatchObject({
			type: "image",
			mimeType: "image/png",
			note: expect.stringContaining("original 4x4, displayed at 2x2"),
		});
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("[Image converted from image/bmp to image/png.]"),
		});
		expect(result.content[1]).toMatchObject({ type: "image" });

		const definition = createReadToolDefinition(root());
		const model = { ...getBuiltinModel("openai", "gpt-4o"), input: ["text" as const] };
		const omitted = await definition.execute("2", { path: "image" }, undefined, undefined, { cwd: root(), model });
		expect(omitted.content).toEqual([
			{
				type: "text",
				text: "Read image file [image/bmp]\n[Image omitted: the current model does not accept image input.]",
			},
		]);
		expect(omitted.details).toEqual({ imageUnsupportedByModel: "gpt-4o" });
	});

	it("cancels before any remote access and closes an aborted stream", async () => {
		const controller = new AbortController();
		const file = join(root(), "real");
		await writeFile(file, "one\ntwo");
		let closed = false;
		const tool = createReadTool(root(), {
			operations: {
				access,
				readFile,
				async *createReadStream() {
					try {
						yield (await readFile(file)).subarray(0, 4);
						controller.abort();
						yield Buffer.from("two");
					} finally {
						closed = true;
					}
				},
			},
		});
		await expect(tool.execute("1", { path: "real" }, controller.signal)).rejects.toThrow("Operation aborted");
		expect(closed).toBe(true);
		await expect(tool.execute("2", { path: "missing" }, controller.signal)).rejects.toThrow("Operation aborted");
	});
});
