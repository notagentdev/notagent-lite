import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach } from "vitest";

export function resourceFixtures() {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "nal-resources-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const path = (...parts: string[]) => join(root, ...parts);
	async function file(relativePath: string, contents: string): Promise<string> {
		const target = path(relativePath);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, contents);
		return target;
	}
	return { path, file };
}
