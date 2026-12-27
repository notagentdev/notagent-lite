import { spawn } from "node:child_process";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGrepTool, createGrepToolDefinition } from "../../src/tools/grep.ts";
import { createAllToolDefinitions, resolveSearchBackend } from "../../src/tools/index.ts";
import { posixOnly } from "../platform.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("grep", () => {
	const root = filesystem();
	afterEach(() => vi.unstubAllEnvs());

	it("keeps pi's schema, context delimiters, match limit detail and empty result", async () => {
		const tool = createGrepToolDefinition(root());
		expect(tool).toMatchObject({
			name: "grep",
			label: "grep",
			parameters: {
				required: ["pattern"],
				properties: {
					context: { type: "number" },
					limit: { type: "number" },
					ignoreCase: { type: "boolean" },
					literal: { type: "boolean" },
				},
			},
		});
		await writeFile(join(root(), "note.txt"), "before\r\nmatch\r\nmatch\r\nafter\r\n");
		await expect(tool.execute("1", { pattern: "match", limit: 1, context: 1, path: "note.txt" })).resolves.toEqual({
			content: [
				{
					type: "text",
					text: "note.txt-1- before\nnote.txt:2: match\nnote.txt-3- match\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]",
				},
			],
			details: { matchLimitReached: 1 },
		});
		await expect(tool.execute("2", { pattern: "absent" })).resolves.toEqual({
			content: [{ type: "text", text: "No matches found" }],
			details: undefined,
		});
	});

	it("resolves ripgrep asynchronously for the host and shares its selection across tool definitions", async () => {
		const base = root();
		const executable = join(base, process.platform === "win32" ? "rg.exe" : "rg");
		const probe = vi.fn(() =>
			spawn(process.execPath, ["-e", 'console.log("ripgrep 14.0")'], {
				cwd: base,
				detached: process.platform !== "win32",
			}),
		);
		const discovery = resolveSearchBackend({
			cwd: base,
			host: {
				platform: process.platform,
				env: { PATH: base },
				spawn(file, args) {
					expect(file).toBe(executable);
					expect(args).toEqual(["--version"]);
					return probe();
				},
			},
		});
		await expect(discovery).resolves.toBe(executable);
		const options = { searchBackend: await discovery };
		expect(createAllToolDefinitions(base, options).grep.description).toContain("Rust regular expressions");
		expect(createAllToolDefinitions(base, options).grep.description).toContain("Rust regular expressions");
		expect(probe).toHaveBeenCalledTimes(1);
		expect(createAllToolDefinitions(base, { searchBackend: "none" }).grep.description).toContain(
			"JavaScript regular expressions",
		);
	});

	it.each(["ripgrep", "JavaScript"])("keeps all matches around binary and unreadable files: %s", async (engine) => {
		const base = root();
		const searchBackend = engine === "ripgrep" ? await resolveSearchBackend() : "none";
		if (engine === "ripgrep" && searchBackend === "none") return;
		await writeFile(join(base, "a.txt"), "needle\n");
		await writeFile(join(base, "b.bin"), `needle\n${"x\n".repeat(200_000)}\0\n`);
		await writeFile(join(base, "c.txt"), "needle\n");
		const tool = createGrepToolDefinition(base, { searchBackend });
		const search = async (path?: string) => {
			const { content } = await tool.execute("1", { pattern: "needle", path });
			return content[0]?.type === "text" ? content[0].text.split("\n").sort() : [];
		};
		expect(await search()).toEqual(["a.txt:1: needle", "b.bin:1: needle", "c.txt:1: needle"]);
		expect(await search("b.bin")).toEqual(["b.bin:1: needle"]);
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const locked = [join(base, "c.txt"), join(base, "locked")];
		await mkdir(join(base, "locked"));
		for (const path of locked) await chmod(path, 0);
		try {
			expect(await search()).toEqual([
				"",
				"[Some files or directories could not be read and were skipped]",
				"a.txt:1: needle",
				"b.bin:1: needle",
			]);
			for (const path of ["c.txt", "locked"]) await expect(search(path)).rejects.toThrow("EACCES");
		} finally {
			for (const path of locked) await chmod(path, 0o700);
		}
	});

	it.each(["ripgrep", "JavaScript"])("ignores the byte order mark and the CR of CRLF line ends: %s", async (engine) => {
		const base = root();
		const searchBackend = engine === "ripgrep" ? await resolveSearchBackend() : "none";
		if (engine === "ripgrep" && searchBackend === "none") return;
		await writeFile(join(base, "crlf.ts"), "\uFEFFimport a;\r\nnext\r\n");
		await writeFile(join(base, "lf.ts"), "import b;\nnext\n");
		const tool = createGrepToolDefinition(base, { searchBackend });
		const search = async (input: { pattern: string; literal?: boolean }) => {
			const { content } = await tool.execute("1", input);
			return content[0]?.type === "text" ? content[0].text.split("\n").sort() : [];
		};
		const imports = ["crlf.ts:1: import a;", "lf.ts:1: import b;"];
		expect(await search({ pattern: ";$" })).toEqual(imports);
		expect(await search({ pattern: "^import" })).toEqual(imports);
		expect(await search({ pattern: "^next$" })).toEqual(["crlf.ts:2: next", "lf.ts:2: next"]);
		// A search for the CR itself still finds the files that contain it.
		expect(await search({ pattern: ";\\r$" })).toEqual(["crlf.ts:1: import a;"]);
		expect(await search({ pattern: ";\r", literal: true })).toEqual(["crlf.ts:1: import a;"]);
	});

	it("skips a file with a line too long for the built-in search and searches the others", async () => {
		const base = root();
		await writeFile(join(base, "a.txt"), "needle\n");
		await writeFile(join(base, "huge.txt"), Buffer.alloc(17 * 1024 * 1024, "x"));
		await writeFile(join(base, "z.txt"), "needle\n");
		const tool = createGrepToolDefinition(base, { searchBackend: "none" });
		const { content } = await tool.execute("1", { pattern: "needle" });
		expect(content[0]?.type === "text" && content[0].text.split("\n").sort()).toEqual([
			"",
			"[Some files or directories could not be read and were skipped]",
			"a.txt:1: needle",
			"z.txt:1: needle",
		]);
		await expect(tool.execute("2", { pattern: "needle", path: "huge.txt" })).rejects.toThrow("size limit");
	});

	posixOnly("uses an executable rg fixture with a /bin/sh shebang").test(
		"standalone grep uses JavaScript without probing PATH",
		async () => {
			const base = root();
			const marker = join(base, "probed");
			await writeFile(join(base, "rg"), '#!/bin/sh\n: > "$NOTAGENT_LITE_PROBE_MARKER"\nprintf "ripgrep 14.0\\n"\n', {
				mode: 0o755,
			});
			await writeFile(join(base, "note"), "needle");
			vi.stubEnv("PATH", base);
			vi.stubEnv("NOTAGENT_LITE_PROBE_MARKER", marker);
			const tool = createGrepToolDefinition(base);
			expect(tool.description).toContain("JavaScript regular expressions");
			await expect(tool.execute("1", { path: "note", pattern: "(?=needle)" })).resolves.toMatchObject({
				content: [{ type: "text", text: "note:1: needle" }],
			});
			await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(resolveSearchBackend({ cwd: base })).resolves.toBe(join(base, "rg"));
			await expect(stat(marker)).resolves.toBeDefined();
		},
	);

	it("Grep describes the selected regex engine and keeps it for the lifetime of the tool", async (context) => {
		const searchBackend = await resolveSearchBackend();
		if (searchBackend === "none") context.skip();
		const base = root();
		await writeFile(join(base, "greek.txt"), "α");
		const rust = createGrepTool(base, { searchBackend });
		vi.stubEnv("PATH", base);
		const javascript = createGrepTool(base);
		expect(rust.description).toContain("Rust regular expressions");
		expect(javascript.description).toContain("JavaScript regular expressions");
		await expect(rust.execute("1", { pattern: "\\p{Greek}" })).resolves.toMatchObject({
			content: [{ type: "text", text: "greek.txt:1: α" }],
		});
		await expect(javascript.execute("1", { pattern: "\\p{Greek}" })).rejects.toThrow(
			"Invalid JavaScript regular expression",
		);
		await expect(rust.execute("2", { pattern: "(?=α)" })).rejects.toThrow("Invalid Rust regular expression");
	});

	it("TOOL-04 preserves spaces and newlines in NUL-framed grep paths", async (context) => {
		const searchBackend = await resolveSearchBackend();
		if (searchBackend === "none") context.skip();
		const name = process.platform === "win32" ? "a name.txt" : "a name\npart.txt";
		await writeFile(join(root(), name), "needle");
		await expect(createGrepTool(root(), { searchBackend }).execute("1", { pattern: "needle" })).resolves.toEqual({
			content: [{ type: "text", text: `${name}:1: needle` }],
			details: undefined,
		});
	});

	it("bounds long lines and output bytes with pi's distinct notices", async () => {
		const line = `needle ${"x".repeat(492)}😀tail`;
		await writeFile(join(root(), "note.txt"), `${line}\n`.repeat(120));
		const tool = createGrepTool(root());
		const result = await tool.execute("1", { pattern: "needle" });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("... [truncated]") });
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("50.0KB limit reached. Some lines truncated to 500 chars."),
		});
		expect(result.details).toMatchObject({
			linesTruncated: true,
			truncation: { truncatedBy: "bytes", totalLines: expect.any(Number) },
		});
	});

	it("TOOL-08 cancels after filesystem metadata and before spawning ripgrep", async () => {
		const controller = new AbortController();
		await writeFile(join(root(), "note"), "needle");
		const tool = createGrepTool(root(), {
			searchBackend: join(root(), "rg-must-not-launch"),
			operations: {
				async isDirectory(path) {
					const result = (await stat(path)).isDirectory();
					controller.abort();
					return result;
				},
			},
		});
		await expect(tool.execute("1", { pattern: "needle" }, controller.signal)).rejects.toThrow("Operation aborted");
	});

	posixOnly("uses a /bin/sh fixture to split stderr bytes with /bin/sleep").test(
		"TOOL-08 decodes split stderr and reports real failures even after partial stdout",
		async () => {
			const bin = join(root(), "bin");
			await mkdir(bin);
			const launcher = String.raw`#!/bin/sh
if [ "$1" = "--version" ]; then
	printf 'ripgrep 1.0\n'
	exit 0
fi
printf 'note.txt\0001:needle\n'
printf '\360\237' >&2
/bin/sleep 0.05
printf '\230\200' >&2
printf '%020000d' 0 >&2
exit 2
`;
			await writeFile(join(bin, "rg"), launcher, { mode: 0o755 });
			vi.stubEnv("PATH", bin);
			const searchBackend = await resolveSearchBackend({ cwd: root() });
			const result = await createGrepTool(root(), { searchBackend })
				.execute("1", { pattern: "needle" })
				.catch((error: unknown) => error);
			expect(result).toBeInstanceOf(Error);
			if (!(result instanceof Error)) throw new Error("Expected a ripgrep failure");
			expect(result.message).toMatch(/^😀0+…$/u);
			expect(Buffer.byteLength(result.message)).toBeLessThan(8300);
		},
	);
});
