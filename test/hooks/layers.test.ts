import { readdir, readFile } from "node:fs/promises";
import { expect, test } from "vitest";

test("Scoped modules import dependencies through their documented public layers", async () => {
	const lowerLayers = { agent: ["process", "fs"], hooks: ["process", "fs"] };
	const violations: string[] = [];
	for (const [module, allowed] of Object.entries(lowerLayers)) {
		const directory = new URL(`../../src/${module}/`, import.meta.url);
		for (const file of await readdir(directory)) {
			if (!file.endsWith(".ts")) continue;
			const source = await readFile(new URL(file, directory), "utf8");
			const crossModule = /\b(import|export)\s+(type\s+)?[^;]*?\bfrom\s+["'](\.\.\/([^/]+)\/[^"']+)["']/g;
			for (const [, , typeOnly, path, dependency] of source.matchAll(crossModule)) {
				if (!path || !dependency) continue;
				if (path !== `../${dependency}/index.ts` || (!typeOnly && !allowed.includes(dependency))) {
					violations.push(`${module}/${file}: ${path}`);
				}
			}
		}
	}
	expect(violations).toEqual([]);
});
