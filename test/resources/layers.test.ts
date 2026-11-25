import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("Resource-layer value imports use module entry points", async () => {
	const directory = new URL("../../src/resources/", import.meta.url);
	for (const file of (await readdir(directory)).filter((name) => name.endsWith(".ts"))) {
		const content = await readFile(new URL(file, directory), "utf8");
		for (const [, module] of content.matchAll(
			/^(?:import(?! type\b)|export(?! type\b))[^;]*? from "(\.\.\/[^"]+)";/gm,
		)) {
			expect(module, file).toMatch(/^\.\.\/[^/]+\/index\.ts$/);
		}
	}
});
