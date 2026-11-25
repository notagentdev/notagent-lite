import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localExists } from "../../src/tools/fs/paths.ts";
import { hasRipgrep } from "../../src/tools/fs/ripgrep.ts";
import { createGrepTool, createGrepToolDefinition } from "../../src/tools/grep.ts";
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

	it("TOOL-13 produces the same output with and without rg on the same ignored tree", async (context) => {
		if (!(await hasRipgrep())) context.skip();
		const base = root();
		for (const name of ["a", "deep", ".git"]) await mkdir(join(base, name));
		const unusual = process.platform === "win32" ? "x name.txt" : "x name\npart.txt";
		await writeFile(join(base, ".gitignore"), "ignored.txt\n");
		for (const name of ["a/first.txt", "a.txt", ".hidden.txt", "ignored.txt", ".git/hidden.txt", `deep/${unusual}`]) {
			await writeFile(join(base, name), "start\nNEE.DLE\nend\n");
		}
		const tool = createGrepTool(base);
		const input = { pattern: "nee.dle", ignoreCase: true, literal: true, glob: "*.txt", context: 1 };
		const external = await tool.execute("1", input);
		const expected = [".hidden.txt", "a/first.txt", "a.txt", `deep/${unusual}`]
			.map((path) => `${path}-1- start\n${path}:2: NEE.DLE\n${path}-3- end`)
			.join("\n");
		expect(external).toEqual({ content: [{ type: "text", text: expected }], details: undefined });
		vi.stubEnv("PATH", base);
		expect(await hasRipgrep()).toBe(false);
		await expect(tool.execute("2", input)).resolves.toEqual(external);
	});

	it("TOOL-04 preserves spaces and newlines in NUL-framed grep paths", async () => {
		const name = process.platform === "win32" ? "a name.txt" : "a name\npart.txt";
		await writeFile(join(root(), name), "needle");
		await expect(createGrepTool(root()).execute("1", { pattern: "needle" })).resolves.toEqual({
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
			matchLimitReached: 100,
			linesTruncated: true,
			truncation: { truncatedBy: "bytes", totalLines: 100 },
		});
	});

	it("TOOL-08 cancels after filesystem metadata and before probing or spawning ripgrep", async () => {
		const controller = new AbortController();
		await writeFile(join(root(), "note"), "needle");
		const tool = createGrepTool(root(), {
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

	it.skipIf(process.platform === "win32")(
		"TOOL-08 aborts during a shared PATH probe without spawning a search",
		async () => {
			const bin = join(root(), "bin");
			const probe = join(root(), "probing");
			const search = join(root(), "searching");
			const release = join(root(), "release");
			await mkdir(bin);
			await writeFile(
				join(bin, "rg"),
				`#!/bin/sh
if [ "$1" = "--version" ]; then
	: > "$BPI_TEST_PROBE"
	while [ ! -f "$BPI_TEST_RELEASE" ]; do
		/bin/sleep 0.05
	done
	printf 'ripgrep 1.0\n'
else
	: > "$BPI_TEST_SEARCH"
fi
`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", bin);
			vi.stubEnv("BPI_TEST_PROBE", probe);
			vi.stubEnv("BPI_TEST_SEARCH", search);
			vi.stubEnv("BPI_TEST_RELEASE", release);
			const controller = new AbortController();
			const result = createGrepTool(root())
				.execute("1", { pattern: "needle" }, controller.signal)
				.catch((error: unknown) => error);
			try {
				for (let tries = 0; tries < 150 && !(await localExists(probe)); tries++) await delay(10);
				expect(await localExists(probe)).toBe(true);
			} finally {
				controller.abort();
				await writeFile(release, "");
			}
			expect(await result).toEqual(new Error("Operation aborted"));
			expect(await hasRipgrep()).toBe(true);
			expect(await localExists(search)).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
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
			const result = await createGrepTool(root())
				.execute("1", { pattern: "needle" })
				.catch((error: unknown) => error);
			expect(result).toBeInstanceOf(Error);
			if (!(result instanceof Error)) throw new Error("Expected a ripgrep failure");
			expect(result.message).toMatch(/^😀0+…$/u);
			expect(Buffer.byteLength(result.message)).toBeLessThan(8300);
		},
	);
});
