import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "rolldown/parseAst";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../src", import.meta.url));

function staticSpecifier(source: unknown): string | undefined {
	if (typeof source !== "object" || source === null) return;
	if ("value" in source && typeof source.value === "string") return source.value;
	if (
		!("type" in source) ||
		source.type !== "TemplateLiteral" ||
		!("quasis" in source) ||
		!Array.isArray(source.quasis) ||
		source.quasis.length !== 1
	)
		return;
	const part: unknown = source.quasis[0];
	if (typeof part !== "object" || part === null || !("value" in part)) return;
	const value = part.value;
	if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string")
		return value.cooked;
}

function* dependencies(value: unknown): Generator<{ specifier: string; typeOnly: boolean }> {
	if (Array.isArray(value)) {
		for (const child of value) yield* dependencies(child);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	if ("source" in value) {
		const specifier = staticSpecifier(value.source);
		if (specifier?.startsWith("."))
			yield {
				specifier,
				typeOnly:
					("importKind" in value && value.importKind === "type") ||
					("exportKind" in value && value.exportKind === "type") ||
					("type" in value && value.type === "TSImportType"),
			};
	}
	for (const child of Object.values(value)) yield* dependencies(child);
}

it("enforces the documented value layers and public module entry points across src", async () => {
	const architecture = await readFile(new URL("../docs/ARCHITECTURE.md", import.meta.url), "utf8");
	const table = /Layering[^\n]*\n\s*```\n([\s\S]*?)\n```/.exec(architecture)?.[1];
	expect(table).toBeDefined();
	const layers = new Map<string, number>(
		table?.split("\n").flatMap((line, index) =>
			line
				.trim()
				.split(/\s+/)
				.map((module) => [module, index + 1]),
		),
	);
	// The public package and binary are entry files above the table. The compatibility
	// facade adapts public APIs for pi extensions and sits alongside the CLI facade.
	layers.set("compat", 1);
	const violations: string[] = [];
	const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts")).sort();
	for (const file of files) {
		const segments = file.split(sep);
		const from = segments.length === 1 ? 0 : layers.get(segments[0] ?? "");
		if (from === undefined) {
			violations.push(`${file} belongs to an undocumented module`);
			continue;
		}
		const path = join(root, file);
		const ast = parseAst(await readFile(path, "utf8"), { lang: "ts" });
		for (const { specifier, typeOnly } of dependencies(ast)) {
			const destination = relative(root, resolve(dirname(path), specifier));
			const [target] = destination.split(sep);
			if (target === segments[0]) continue;
			const to = target && layers.get(target);
			if (destination !== join(target ?? "", "index.ts") || !to || (!typeOnly && to <= from)) {
				violations.push(`${file} → ${specifier}`);
			}
		}
	}
	expect(violations).toEqual([]);
});
