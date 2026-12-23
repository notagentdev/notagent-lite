import { mkdir, symlink, unlink } from "node:fs/promises";
import { expect, test } from "vitest";
import {
	expandSkillCommand,
	formatSkillsForPrompt,
	loadSkills,
	loadSkillsFromDir,
	parseSkillBlock,
} from "../../src/resources/index.ts";
import { resourceFixtures } from "./fixtures.ts";

const { path, file } = resourceFixtures();

test("Skills use frontmatter names, fall back to the parent, and retain usable entries with validation warnings", async () => {
	const description = "x".repeat(1025);
	const invalid = await file(
		"skills/a/SKILL.md",
		`---\nname: -Bad--${"a".repeat(60)}\ndescription: ${description}\ncompatibility: ${"c".repeat(501)}\n---\nBody`,
	);
	const missing = await file("skills/missing/SKILL.md", "---\nname: missing\ndescription: ' '\n---\nBody");
	const malformed = await file("skills/broken/SKILL.md", "---\ndescription: [\n---\n");
	await file("skills/outer/fallback/SKILL.md", "---\ndescription: Helps with fallback\n---\nBody");
	await file("skills/standalone.md", "---\nname: standalone\ndescription: Standalone instructions\n---\nBody");
	await file("skills/notes.md", "Markdown without skill metadata");
	const { skills, diagnostics } = await loadSkillsFromDir({ dir: path("skills"), source: "user" });
	expect(skills.map(({ name }) => name)).toEqual([`-Bad--${"a".repeat(60)}`, "fallback", "standalone"]);
	expect(skills[0]?.description).toBe(description);
	expect(diagnostics.filter(({ path }) => path === invalid).map(({ message }) => message)).toEqual([
		expect.stringContaining("description exceeds 1024"),
		"compatibility exceeds 500 characters (501)",
		`name "-Bad--${"a".repeat(60)}" does not match parent directory "a"`,
		expect.stringContaining("name exceeds 64"),
		expect.stringContaining("invalid characters"),
		expect.stringContaining("start or end"),
		expect.stringContaining("consecutive hyphens"),
	]);
	expect(diagnostics).toContainEqual({ path: missing, message: "description is required", type: "warning" });
	expect(diagnostics).toContainEqual(expect.objectContaining({ path: malformed, type: "warning" }));
});

test("A skill's frontmatter with unquoted colons in a value loads with a warning, as other clients accept it", async () => {
	const colon = await file(
		"skills/colon/SKILL.md",
		"---\nname: colon\ndescription: Use when: the user asks about PDFs\nlicense: MIT\n---\nKeep: this body line",
	);
	const broken = await file("skills/broken/SKILL.md", "---\nname: broken\ndescription: [\n---\n");
	const { skills, diagnostics } = await loadSkillsFromDir({ dir: path("skills"), source: "user" });
	expect(skills).toMatchObject([{ name: "colon", description: "Use when: the user asks about PDFs" }]);
	expect(diagnostics).toEqual([
		expect.objectContaining({ path: broken, type: "warning" }),
		{
			path: colon,
			type: "warning",
			message: "frontmatter is not valid YAML; values containing ': ' were read as quoted strings",
		},
	]);
	// Invoking the skill reads its body without parsing the frontmatter again.
	expect(await expandSkillCommand("/skill:colon now", skills)).toContain("Keep: this body line\n</skill>\n\nnow");
});

test("The colon fallback quotes a value ending in a colon without taking the next line into it", async () => {
	await file("skills/trailing/SKILL.md", "---\nname: trailing\nnote: see:\ndescription: Use for demos\n---\nBody");
	const { skills } = await loadSkillsFromDir({ dir: path("skills"), source: "user" });
	expect(skills).toMatchObject([{ name: "trailing", description: "Use for demos" }]);
});

test("A skill root stops descent and nested discovery respects ignore files and skips dependency directories", async () => {
	const skill = (name: string) => `---\nname: ${name}\ndescription: Help\n---\nBody`;
	await file("skills/.gitignore", "/git-ignored/\n");
	await file("skills/.ignore", "ignored/\n");
	await file("skills/.fdignore", "fd-ignored/\n");
	for (const name of ["git-ignored", "ignored", "fd-ignored", "node_modules", ".hidden"]) {
		await file(`skills/${name}/SKILL.md`, skill("invisible"));
	}
	await file("skills/collection/.ignore", "blocked/\n");
	await file("skills/collection/blocked/SKILL.md", skill("blocked"));
	await file("skills/collection/nested.md", skill("nested-standalone"));
	await file("skills/collection/allowed/SKILL.md", skill("allowed"));
	await file("skills/root/SKILL.md", skill("root"));
	await file("skills/root/nested/SKILL.md", skill("nested"));
	const { skills, diagnostics } = await loadSkillsFromDir({ dir: path("skills"), source: "project" });
	expect(skills.map(({ name }) => name)).toEqual(["allowed", "root"]);
	expect(diagnostics).toEqual([]);
});

test("A symlink alias loads once and a directory symlink cycle produces a diagnostic", async () => {
	await file("skills/real/SKILL.md", "---\nname: real\ndescription: Test\n---\nBody");
	await symlink(path("skills", "real"), path("skills", "alias"), "junction");
	await symlink(path("skills"), path("skills", "loop"), "junction");
	const { skills, diagnostics } = await loadSkills({
		agentDir: path("agent"),
		cwd: path(),
		includeDefaults: false,
		skillPaths: ["skills"],
	});
	expect(skills.map(({ name }) => name)).toEqual(["real"]);
	expect(diagnostics).toEqual([
		expect.objectContaining({ path: path("skills", "loop"), message: "Skill directory symlink cycle" }),
	]);
});

test("Trusted .agents skills use pi layout, nearest ancestor precedence and the usual skill diagnostics", async () => {
	const skill = (name: string) => `---\nname: ${name}\ndescription: Help\n---\nBody`;
	const project = await file("repo/deep/.agents/skills/near/skill.md", skill("shared"));
	const ancestor = await file("repo/.agents/skills/outer/skill.md", skill("shared"));
	const legacy = await file("repo/deep/.pi/skills/pi-first.md", skill("pi-first"));
	await file("repo/deep/.agents/skills/near/pi-first.md", skill("pi-first"));
	const home = await file("home/.agents/skills/user/SKILL.md", skill("personal"));
	await file("home/.pi/agent/skills/personal.md", skill("personal"));
	await file("repo/deep/.agents/skills/near/ignored.md", skill("ignored"));
	await file("repo/deep/.agents/skills/near/.ignore", "ignored.md\n");
	await file("repo/deep/.agents/skills/loose.md", skill("loose"));
	const invalid = await file("repo/deep/.agents/skills/malformed/SKILL.md", "---\nname: malformed\n---\n");
	const options = {
		cwd: path("repo", "deep"),
		homeDir: path("home"),
		agentDir: path("agent"),
		includeDefaults: true,
		skillPaths: [],
	};
	const trusted = await loadSkills({ ...options, projectTrusted: true });
	expect(trusted.skills.map(({ name }) => name)).toEqual(["pi-first", "shared", "personal"]);
	expect(trusted.skills.find(({ name }) => name === "shared")).toMatchObject({
		filePath: project,
		sourceInfo: { scope: "project", baseDir: path("repo", "deep", ".agents") },
	});
	expect(trusted.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ path: invalid, message: "description is required" }),
			expect.objectContaining({ collision: expect.objectContaining({ winnerPath: project, loserPath: ancestor }) }),
			expect.objectContaining({ collision: expect.objectContaining({ winnerPath: legacy, name: "pi-first" }) }),
			expect.objectContaining({ collision: expect.objectContaining({ loserPath: home, name: "personal" }) }),
		]),
	);
	const untrusted = await loadSkills(options);
	expect(untrusted.skills.map(({ name }) => name)).toEqual(["personal"]);
	expect(untrusted.diagnostics.some(({ path }) => path === invalid)).toBe(false);
});

test("The user's .agents skills retain user scope when the workspace is beneath the home directory", async () => {
	const personal = await file("home/.agents/skills/personal/SKILL.md", "---\nname: personal\ndescription: Help\n---\n");
	await mkdir(path("home", "repo"));
	const options = {
		cwd: path("home", "repo"),
		homeDir: path("home"),
		agentDir: path("agent"),
		includeDefaults: true,
		skillPaths: [],
	};
	for (const projectTrusted of [false, true]) {
		const { skills, diagnostics } = await loadSkills({ ...options, projectTrusted });
		expect(skills).toMatchObject([{ name: "personal", filePath: personal, sourceInfo: { scope: "user" } }]);
		expect(diagnostics).toEqual([]);
	}
});

test("The skills XML escapes metadata and advertises visible skills in input order", async () => {
	await file("skills/a&b/SKILL.md", "---\nname: first\ndescription: 'A & B < C > D \"quoted\"'\n---\nRead this");
	await file(
		"skills/b/SKILL.md",
		"---\nname: hidden\ndescription: Manual only\ndisable-model-invocation: true\n---\nRead this",
	);
	await file("skills/c/SKILL.md", "---\nname: last\ndescription: Last\n---\nRead this");
	const { skills } = await loadSkillsFromDir({ dir: path("skills"), source: "project" });
	const block = formatSkillsForPrompt(skills, "powershell");
	expect(block).toContain("load its file with PowerShell before doing the work it covers");
	expect(block).toContain("do not load skills to browse them");
	expect(block).toContain("<description>A &amp; B &lt; C &gt; D &quot;quoted&quot;</description>");
	expect(block.indexOf("<name>first</name>")).toBeLessThan(block.indexOf("<name>last</name>"));
	expect(block).not.toContain("hidden");
	expect(formatSkillsForPrompt(skills.filter(({ disableModelInvocation }) => disableModelInvocation))).toBe("");
});

test("Manual skill invocation expands instructions, resolves escaped attributes, and carries user text", async () => {
	const physical = await file(
		"skills/a&b/SKILL.md",
		"---\nname: manual\ndescription: Manual only\ndisable-model-invocation: true\n---\nDo the work.\n",
	);
	const { skills } = await loadSkillsFromDir({ dir: path("skills"), source: "project" });
	const expanded = await expandSkillCommand("/skill:manual    focus\non this ", skills);
	expect(expanded).toContain("a&amp;b");
	expect(parseSkillBlock(expanded)).toEqual({
		name: "manual",
		location: physical,
		content: `References are relative to ${path("skills", "a&b")}.\n\nDo the work.`,
		userMessage: "focus\non this",
	});
	expect(parseSkillBlock(await expandSkillCommand("/skill:manual", skills))?.userMessage).toBeUndefined();
	expect(parseSkillBlock("ordinary message")).toBeNull();
	expect(await expandSkillCommand("/skill:unknown", skills)).toBe("/skill:unknown");
	expect(await expandSkillCommand("ordinary message", skills)).toBe("ordinary message");
	await unlink(physical);
	await expect(expandSkillCommand("/skill:manual", skills)).rejects.toThrow(/ENOENT/);
});

test("A nested ignore file applies at every depth below it, and a pattern with a slash only at its place", async () => {
	const skill = (name: string) => `---\nname: ${name}\ndescription: Help\n---\nBody`;
	await file("skills/sub/.gitignore", "build\n/top\ncache/\n!keep/build\n");
	for (const name of ["build/one", "deep/build/two", "top/three", "deep/cache/four"])
		await file(`skills/sub/${name}/SKILL.md`, skill("hidden"));
	await file("skills/sub/deep/top/five/SKILL.md", skill("five"));
	await file("skills/sub/keep/build/six/SKILL.md", skill("six"));
	await file("skills/other/build/seven/SKILL.md", skill("seven"));
	const { skills } = await loadSkillsFromDir({ dir: path("skills"), source: "project" });
	expect(skills.map(({ name }) => name).sort()).toEqual(["five", "seven", "six"]);
});

test("A skill command takes its message after any white space", async () => {
	await file("skills/demo/SKILL.md", "---\nname: demo\ndescription: Help\n---\nBody");
	const { skills } = await loadSkillsFromDir({ dir: path("skills"), source: "user" });
	for (const separator of [" ", "\n", "\t"])
		expect(parseSkillBlock(await expandSkillCommand(`/skill:demo${separator}do it`, skills))?.userMessage).toBe(
			"do it",
		);
	expect(await expandSkillCommand("/skill:other\ndo it", skills)).toBe("/skill:other\ndo it");
});
