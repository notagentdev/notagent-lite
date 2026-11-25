import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type ManifestOptions, resolvePackageManifest } from "../../src/packages/index.ts";

let root: string;
const options = { scope: "user", source: "npm:fixture" } as const;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "bpi-package-manifest-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function write(path: string, text = "") {
	const destination = join(root, path);
	await mkdir(dirname(destination), { recursive: true });
	await writeFile(destination, text);
}

async function names(filters: ManifestOptions = options) {
	return (await resolvePackageManifest(root, filters)).map(
		({ kind, path }) => `${kind}:${relative(root, path).split(sep).join("/")}`,
	);
}

it("uses conventional discovery when the manifest contains only gallery metadata", async () => {
	await write("package.json", '{"pi":{"image":"https://example.org/image"}}');
	await write("extensions/plain.ts");
	await write("extensions/.hidden.ts");
	await write("extensions/skip.js");
	await write("extensions/.gitignore", "skip.js\n");
	await write("extensions/nested/index.js");
	await write("extensions/nested/index.ts");
	await write("extensions/nested/extra.ts");
	await write("extensions/manifest/package.json", '{"pi":{"extensions":["entry.js"]}}');
	await write("extensions/manifest/index.ts");
	await write("extensions/manifest/entry.js");
	await write("extensions/no-entry/extra.ts");
	await write("extensions/node_modules/index.ts");
	await write("skills/root.md");
	await write("skills/one/SKILL.md");
	await write("skills/one/two/SKILL.md");
	await write("skills/group/.ignore", "*.md\n!SKILL.md\n");
	await write("skills/group/nested/SKILL.md");
	await write("skills/ignored/readme.md");
	await write("prompts/nested/prompt.md");
	await write("themes/color.json");
	expect(await names()).toEqual([
		"extensions:extensions/manifest/entry.js",
		"extensions:extensions/nested/index.ts",
		"extensions:extensions/plain.ts",
		"skills:skills/group/nested/SKILL.md",
		"skills:skills/one/SKILL.md",
		"skills:skills/root.md",
		"prompts:prompts/nested/prompt.md",
		"themes:themes/color.json",
	]);
	await write("extensions/index.ts");
	expect((await names()).filter((name) => name.startsWith("extensions:"))).toEqual(["extensions:extensions/index.ts"]);
});

it("limits discovery to manifest paths and accepts glob, directory, and explicit hidden entries", async () => {
	await write(
		"package.json",
		JSON.stringify({
			pi: {
				extensions: ["./custom/*.{ts,js}", "!custom/skip.ts", "./.entry.ts"],
				skills: ["custom/skills"],
				prompts: [],
			},
		}),
	);
	await write("custom/a.ts");
	await write("custom/b.js");
	await write("custom/skip.ts");
	await write("custom/.hidden.ts");
	await write(".entry.ts");
	await write("custom/skills/a/SKILL.md");
	await write("skills/undeclared/SKILL.md");
	await write("prompts/undeclared.md");
	await write("themes/undeclared.json");
	await write("CHANGELOG.md");
	expect(await names()).toEqual([
		"extensions:custom/a.ts",
		"extensions:custom/b.js",
		"extensions:.entry.ts",
		"skills:custom/skills/a/SKILL.md",
	]);
	const resources = await resolvePackageManifest(root, options);
	expect(resources[0]?.sourceInfo).toEqual({
		path: join(root, "custom", "a.ts"),
		source: "npm:fixture",
		scope: "user",
		origin: "package",
		baseDir: root,
		changelogPath: join(root, "CHANGELOG.md"),
	});
	expect(
		await names({ ...options, prompts: ["**"], themes: ["**"], extensions: ["custom/skip.ts", "+custom/skip.ts"] }),
	).toEqual(["skills:custom/skills/a/SKILL.md"]);
});

it("applies include globs, skill directory aliases, exact overrides and explicit empty filters", async () => {
	for (const name of [
		"extensions/a.ts",
		"extensions/b.ts",
		"extensions/c.js",
		"skills/s1/SKILL.md",
		"skills/s2/SKILL.md",
		"prompts/a.md",
		"themes/a.json",
	]) {
		await write(name);
	}
	expect(
		await names({
			...options,
			extensions: ["*.ts", "!b.ts", "+./extensions/b.ts", "+extensions/c.js", "-extensions/c.js"],
			skills: ["s1", "s2", "!skills/s?", "+skills/s1"],
			prompts: [],
		}),
	).toEqual([
		"extensions:extensions/a.ts",
		"extensions:extensions/b.ts",
		"skills:skills/s1/SKILL.md",
		"themes:themes/a.json",
	]);
	expect(await names({ ...options, autoload: false })).toEqual([]);
	expect(
		await names({ ...options, autoload: false, extensions: ["!*.ts", "a.ts", "+extensions/c.js", "-extensions/c.js"] }),
	).toEqual(["extensions:extensions/a.ts"]);
});

it("handles explicit symlinked roots and prunes a recursive conventional symlink", async () => {
	await write(".linked/index.ts");
	await write("prompts/nested/things.md");
	await symlink(join(root, "prompts"), join(root, "prompts", "nested", "loop"), "junction");
	expect(await names()).toEqual(["prompts:prompts/nested/things.md"]);
	await symlink(join(root, ".linked"), join(root, ".external"), "junction");
	await write("package.json", '{"pi":{"extensions":[".external"]}}');
	expect(await names()).toEqual(["extensions:.external/index.ts"]);
});

it("supports a standalone local extension and rejects manifest traversal", async () => {
	await write("script.ts");
	const path = join(root, "script.ts");
	expect(await resolvePackageManifest(path, options)).toMatchObject([{ kind: "extensions", path }]);
	await write("package.json", '{"pi":{"extensions":["./nested/../../other.ts"]}}');
	await expect(resolvePackageManifest(root, options)).rejects.toThrow("Invalid pi manifest path");
	await write("package.json", '{"pi":{"extensions":["{..,safe}/*.ts"]}}');
	await expect(resolvePackageManifest(root, options)).rejects.toThrow("Invalid pi manifest path");
});

it("An empty nested pi.extensions list suppresses index fallback", async () => {
	await write("extensions/disabled/package.json", '{"pi":{"extensions":[]}}');
	await write("extensions/disabled/index.ts");
	await write("extensions/enabled/index.ts");
	expect(await names()).toEqual(["extensions:extensions/enabled/index.ts"]);
});
