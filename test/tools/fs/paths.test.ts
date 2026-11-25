import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveToolPath } from "../../../src/tools/fs/paths.ts";
import { posixOnly } from "../../platform.ts";
import { filesystem } from "./fixtures.ts";

describe("file paths", () => {
	const root = filesystem();

	it("TOOL-04 tries literal @ and curly-quote spellings before any fallback", async () => {
		const base = root();
		for (const name of ["@note", "note", "it’s", "it's"]) await writeFile(join(base, name), name);
		await expect(resolveToolPath("@note", base)).resolves.toBe(join(base, "@note"));
		await expect(resolveToolPath("it’s", base)).resolves.toBe(join(base, "it’s"));
		await expect(resolveToolPath("it's", base)).resolves.toBe(join(base, "it's"));
		await expect(resolveToolPath(pathToFileURL(join(base, "note")).href, base)).resolves.toBe(join(base, "note"));
		await expect(resolveToolPath("@it’s", base)).resolves.toBe(join(base, "it’s"));
	});

	posixOnly("requires POSIX symlink traversal and a slash-delimited literal path").test(
		"lets the filesystem interpret parent traversal through a symlink",
		async () => {
			const base = root();
			const dir = join(base, "target");
			await mkdir(join(dir, "child"), { recursive: true });
			await symlink(join(dir, "child"), join(base, "alias"), "dir");
			await writeFile(join(dir, "note"), "target");
			await writeFile(join(base, "note"), "base");
			await expect(resolveToolPath("alias/../note", base)).resolves.toBe(`${base}/alias/../note`);
		},
	);
});

it("refuses a missing literal path with more than one normalization candidate", async () => {
	const base = process.cwd();
	const candidates = new Set([join(base, "report a ’"), join(base, "report a '")]);
	await expect(resolveToolPath("report\u00a0a ’", base, (path) => candidates.has(path))).rejects.toThrow(
		"Ambiguous path",
	);
});
