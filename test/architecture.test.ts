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

function* dependencies(value: unknown): Generator<{ specifier: string | undefined; typeOnly: boolean }> {
	if (Array.isArray(value)) {
		for (const child of value) yield* dependencies(child);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	if ("source" in value) {
		const specifier = staticSpecifier(value.source);
		if (specifier?.startsWith(".") || ("type" in value && value.type === "ImportExpression" && specifier === undefined))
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
		violations.push(...importViolations(file, await readFile(join(root, file), "utf8"), layers, from));
	}
	expect(violations).toEqual([]);
});

function importViolations(file: string, source: string, layers: ReadonlyMap<string, number>, from: number): string[] {
	const path = join(root, file);
	const violations: string[] = [];
	for (const { specifier, typeOnly } of dependencies(parseAst(source, { lang: "ts" }))) {
		if (specifier === undefined) {
			// The extension loader imports an explicitly supplied file URL, including in a consumer install.
			if (file !== join("extensions", "loader.ts")) violations.push(`${file} → unresolved dynamic import`);
			continue;
		}
		const destination = relative(root, resolve(dirname(path), specifier));
		const [target] = destination.split(sep);
		if (target === file.split(sep)[0]) continue;
		const to = target && layers.get(target);
		const mcpValidation = file === join("extensions", "mcp-servers.ts") && destination === join("mcp", "validation.ts");
		const extensionLoadsMcp = file.split(sep)[0] === "extensions" && destination === join("mcp", "index.ts");
		if (
			extensionLoadsMcp ||
			(!mcpValidation && destination !== join(target ?? "", "index.ts")) ||
			!to ||
			(!typeOnly && to <= from)
		)
			violations.push(`${file} → ${specifier}`);
	}
	return violations;
}

it("rejects forbidden value edges and unresolved imports while allowing public type edges", () => {
	const file = join("agent", "mutation.ts");
	const layers = new Map([
		["ui", 3],
		["agent", 7],
	]);
	expect(importViolations(file, 'import("../" + "ui/index.ts")', layers, 7)).toEqual([
		`${file} → unresolved dynamic import`,
	]);
	expect(importViolations(file, 'import "../ui/index.ts"', layers, 7)).toEqual([`${file} → ../ui/index.ts`]);
	expect(importViolations(file, 'import type { Theme } from "../ui/index.ts"', layers, 7)).toEqual([]);
});

it("keeps the MCP extension entry out of the extension host", () => {
	const file = join("extensions", "mcp-servers.ts");
	const layers = new Map([
		["extensions", 6],
		["mcp", 7],
	]);
	expect(importViolations(file, 'import { validate } from "../mcp/validation.ts"', layers, 6)).toEqual([]);
	expect(importViolations(file, 'import "../mcp/index.ts"', layers, 6)).toEqual([`${file} → ../mcp/index.ts`]);
});
