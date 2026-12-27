import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { findFiles, resolveAttachments } from "../../../src/modes/interactive/attachments.ts";
import { fixture } from "../../core/fixture.ts";

async function attached(text: string): Promise<string[]> {
	const { cwd } = await fixture();
	for (const name of ["a.ts", "b.ts", "c d.ts", "odd(1).ts", "ends."])
		await writeFile(join(cwd, name), `content of ${name}`);
	const result = await resolveAttachments(text, cwd, { resize: false }, new AbortController().signal);
	expect(result.text.startsWith(text)).toBe(true);
	return [...result.text.matchAll(/<file path="([^"]+)">/g)].flatMap(([, path]) => path ?? []);
}

it.each([
	["Read (@a.ts), please", ["a.ts"]],
	["Read @a.ts, @b.ts.", ["a.ts", "b.ts"]],
	['Is it @a.ts? Or [@b.ts]! Or (@"c d.ts").', ["a.ts", "b.ts", "c d.ts"]],
	['Compare "@a.ts" and `@b.ts`', ["a.ts", "b.ts"]],
	["Read @odd(1).ts; and @ends.", ["odd(1).ts", "ends."]],
	['var path = @"C:\\\\missing.ts"; Call(@"text")', []],
	["Mail me@a.ts or use @scope/name, @Decorator() and (@missing.ts)", []],
])("finds the files in %j", async (text, files) => {
	expect(await attached(text)).toEqual(files);
});

it("reports a quoted reference that stands alone and names no file", async () => {
	await expect(attached('Read @"missing file.ts" now')).rejects.toThrow("Could not read @missing file.ts");
});

it.each(["wow!", "!w", "a(1)[x]+", "@b"])("offers the file whose name contains %j", async (query) => {
	const { cwd } = await fixture();
	for (const name of ["wow!.md", "!w.md", "a(1)[x]+.md", "@b.md", "other.md"]) await writeFile(join(cwd, name), "");
	expect(await findFiles(cwd, query, new AbortController().signal)).toEqual([`${query}.md`]);
});
