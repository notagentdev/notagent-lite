import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("Scoped modules import dependencies through their documented public layers", async () => {
	const source = fileURLToPath(new URL("../../src/", import.meta.url));
	const violations: string[] = [];
	for (const module of ["fs", "process", "tools"]) {
		const root = join(source, module);
		const files = await readdir(root, { recursive: true });
		for (const name of files.filter((file) => file.endsWith(".ts"))) {
			const path = join(root, name);
			const contents = await readFile(path, "utf8");
			const imports = /^(?:import|export)\s+(type\s+)?[^;]*?\bfrom\s*["'](\.[^"']+)["']|^import\s*["'](\.[^"']+)["']/gm;
			for (const [, typeOnly, imported, sideEffect] of contents.matchAll(imports)) {
				const specifier = imported ?? sideEffect;
				if (!specifier) continue;
				const [target, entry] = relative(source, resolve(dirname(path), specifier)).split(sep);
				if (target === module) continue;
				const lowerLayer = module === "tools" && (target === "process" || target === "fs");
				if (entry !== "index.ts" || (!typeOnly && !lowerLayer)) violations.push(`${module}/${name} → ${specifier}`);
			}
		}
	}
	expect(violations).toEqual([]);
});
