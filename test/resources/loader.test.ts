import { unlink, writeFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { buildSystemPrompt, ResourceLoader } from "../../src/resources/index.ts";
import { resourceFixtures } from "./fixtures.ts";

const { path, file } = resourceFixtures();
const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nDo work`;

test("Project resources come before user resources, then extra resources, with first-winner diagnostics", async () => {
	const scopes = ["repo/.notagent-lite", "agent", "repo/.pi", "home/.pi/agent", "repo/extras"];
	for (const [index, location] of scopes.entries()) {
		await file(`${location}/skills/dupe/SKILL.md`, skill("dupe", `From scope ${index}`));
		await file(`${location}/prompts/dupe.md`, `From scope ${index}`);
		await file(`${location}/skills/unique-${index}/SKILL.md`, skill(`unique-${index}`, "Unique"));
		await file(`${location}/prompts/unique-${index}.md`, "Unique");
	}
	const loader = new ResourceLoader({
		cwd: path("repo"),
		agentDir: path("agent"),
		homeDir: path("home"),
		projectTrusted: true,
		additionalSkillPaths: ["extras/skills"],
		additionalPromptTemplatePaths: ["extras/prompts"],
	});
	await loader.reload();
	expect(loader.getSkills().skills.map(({ name, sourceInfo }) => [name, sourceInfo.source, sourceInfo.scope])).toEqual([
		["dupe", "local", "project"],
		["unique-0", "local", "project"],
		["unique-2", "pi", "project"],
		["unique-1", "local", "user"],
		["unique-3", "pi", "user"],
		["unique-4", "local", "temporary"],
	]);
	expect(loader.getPrompts().prompts.map(({ name }) => name)).toEqual([
		"dupe",
		"unique-0",
		"unique-2",
		"unique-1",
		"unique-3",
		"unique-4",
	]);
	const collisions = loader.getDiagnostics().map(({ collision }) => collision);
	expect(collisions).toHaveLength(8);
	expect(collisions[0]).toMatchObject({
		resourceType: "skill",
		name: "dupe",
		winnerPath: path("repo", ".notagent-lite", "skills", "dupe", "SKILL.md"),
		loserPath: path("repo", ".pi", "skills", "dupe", "SKILL.md"),
	});
	expect(collisions[4]).toMatchObject({
		resourceType: "prompt",
		winnerPath: path("repo", ".notagent-lite", "prompts", "dupe.md"),
	});
});

test("An untrusted project contributes context while configured project resources stay gated", async () => {
	await file("repo/.notagent-lite/prompts/project.md", "Project");
	await file("repo/.pi/prompts/legacy.md", "Legacy");
	await file("repo/.pi/skills/legacy/SKILL.md", skill("legacy", "Legacy"));
	await file("repo/.notagent-lite/local/SKILL.md", skill("project-extra", "Project extra"));
	await file("agent/custom/global.md", "Global settings");
	await file("repo/explicit.md", "Explicit");
	const context = await file("repo/CLAUDE.md", "Untrusted local instructions");
	const ancestor = await file("AGENTS.md", "Untrusted ancestor instructions");
	const global = await file("agent/AGENTS.md", "Global instructions");
	const getProjectSettings = vi.fn(() => ({ skills: ["local"] }));
	const loader = new ResourceLoader({
		cwd: path("repo"),
		agentDir: path("agent"),
		homeDir: path("home"),
		settingsManager: { getProjectSettings, getGlobalSettings: () => ({ prompts: ["custom/global.md"] }) },
		additionalPromptTemplatePaths: ["explicit.md"],
	});
	await loader.reload();
	expect(getProjectSettings).not.toHaveBeenCalled();
	expect(loader.getPrompts().prompts.map(({ name }) => name)).toEqual(["global", "explicit"]);
	expect(loader.getSkills().skills).toEqual([]);
	expect(loader.getAgentsFiles().agentsFiles).toEqual([{ path: global, content: "Global instructions" }]);
	const prompt = buildSystemPrompt({ cwd: path("repo"), contextFiles: loader.getContextFiles() });
	expect(prompt).toContain("Global instructions");
	expect(prompt).not.toContain("Untrusted ancestor instructions");
	expect(prompt).not.toContain("Untrusted local instructions");
	expect(loader.getDiagnostics()).toEqual(
		expect.arrayContaining(
			[context, ancestor].map((path) => ({
				path,
				type: "warning",
				message: "Skipped automatic context because the project is untrusted",
			})),
		),
	);

	await loader.reload({ projectTrusted: true });
	expect(loader.getAgentsFiles().agentsFiles.map(({ path }) => path)).toEqual(
		expect.arrayContaining([global, ancestor, context]),
	);
	expect(getProjectSettings).toHaveBeenCalledOnce();
	expect(loader.getSkills().skills.map(({ name }) => name)).toEqual(["legacy", "project-extra"]);
	expect(loader.getPrompts().prompts.map(({ name }) => name)).toEqual(["project", "legacy", "global", "explicit"]);
});

test("Disabling automatic context passes an empty list to the context override and uses its replacement", async () => {
	await file("repo/AGENTS.md", "Project instructions");
	await file("agent/CLAUDE.md", "User instructions");
	const custom = { path: path("custom.md"), content: "Custom instructions" };
	const agentsFilesOverride = vi.fn(() => ({ agentsFiles: [custom] }));
	const loader = new ResourceLoader({
		cwd: path("repo"),
		agentDir: path("agent"),
		homeDir: path("home"),
		noContextFiles: true,
		agentsFilesOverride,
	});
	await loader.reload();
	expect(agentsFilesOverride).toHaveBeenCalledExactlyOnceWith({ agentsFiles: [] });
	expect(loader.getAgentsFiles().agentsFiles).toEqual([custom]);
});

test("Extension paths resolve from the cwd, carry author metadata, and can be replaced on reload", async () => {
	await file(
		"repo/shared/offline/SKILL.md",
		"---\nname: offline\ndescription: Offline mode\ndisable-model-invocation: true\n---\nBody",
	);
	const prompt = await file("repo/shared/action.md", "---\nargument-hint: '<target>'\n---\nAct on $1");
	const loader = new ResourceLoader({
		cwd: path("repo"),
		agentDir: path("agent"),
		homeDir: path("home"),
		noContextFiles: true,
	});
	await loader.reload();
	const metadata = { source: "npm:resource-kit", scope: "user", origin: "package", baseDir: "../extension" } as const;
	await loader.extendResources({
		skillPaths: [{ path: "shared/offline", metadata }],
		promptPaths: [{ path: "shared/action.md", metadata }],
	});
	const [command, skillCommand] = loader.getCommands();
	expect(command).toEqual({
		name: "action",
		description: "Act on $1",
		source: "prompt",
		sourceInfo: {
			path: prompt,
			source: metadata.source,
			scope: metadata.scope,
			origin: metadata.origin,
			baseDir: path("extension"),
		},
	});
	expect(skillCommand).toMatchObject({
		name: "skill:offline",
		description: "Offline mode",
		source: "skill",
		sourceInfo: { source: metadata.source },
	});
	expect(loader.getPrompts().prompts[0]?.argumentHint).toBe("<target>");

	await writeFile(prompt, "Updated");
	await loader.reload();
	expect(loader.getPrompts().prompts[0]?.content).toBe("Updated");
	await unlink(prompt);
	await loader.reload();
	expect(loader.getPrompts().diagnostics).toContainEqual(expect.objectContaining({ path: prompt, type: "warning" }));
	await loader.reload({ extensionPaths: {} });
	expect(loader.getCommands()).toEqual([]);
	expect(loader.getDiagnostics()).toEqual([]);
});

test("Default-resource switches still allow explicitly supplied files and a failed reload leaves the snapshot usable", async () => {
	await file("repo/.notagent-lite/prompts/default.md", "Default");
	await file("repo/.notagent-lite/skills/default/SKILL.md", skill("default", "Default"));
	await file("repo/extra.md", "Extra");
	await file("repo/manual/SKILL.md", skill("manual", "Manual"));
	const getGlobalSettings = vi.fn(() => ({}));
	const loader = new ResourceLoader({
		agentDir: path("agent"),
		cwd: path("repo"),
		homeDir: path("home"),
		projectTrusted: true,
		noPromptTemplates: true,
		noSkills: true,
		noContextFiles: true,
		additionalPromptTemplatePaths: ["extra.md"],
		additionalSkillPaths: ["manual"],
		settingsManager: { getGlobalSettings, getProjectSettings: () => ({}) },
	});
	await loader.reload();
	expect(loader.getCommands().map(({ name }) => name)).toEqual(["extra", "skill:manual"]);
	expect(loader.getAgentsFiles()).toEqual({ agentsFiles: [] });

	getGlobalSettings.mockImplementationOnce(() => {
		throw new Error("settings unavailable");
	});
	await expect(loader.reload()).rejects.toThrow("settings unavailable");
	expect(loader.getCommands().map(({ name }) => name)).toEqual(["extra", "skill:manual"]);
	await expect(loader.reload()).resolves.toBeUndefined();
});

test("System prompt overrides and append files respect trust and preserve source paths", async () => {
	const global = await file("agent/SYSTEM.md", "\uFEFFGlobal");
	const project = await file("repo/.notagent-lite/SYSTEM.md", "Project");
	const append = await file("repo/.notagent-lite/APPEND_SYSTEM.md", "Project addendum");
	const options = { agentDir: path("agent"), cwd: path("repo"), homeDir: path("home") };
	const loader = new ResourceLoader(options);
	await loader.reload();
	expect(loader.getSystemPrompt()).toBe("Global");
	expect(loader.getSystemPromptSource()).toMatchObject({ path: global, scope: "user" });
	expect(loader.getAppendSystemPrompt()).toEqual([]);
	await loader.reload({ projectTrusted: true });
	expect(loader.getSystemPrompt()).toBe("Project");
	expect(loader.getSystemPromptSource()).toMatchObject({ path: project, scope: "project" });
	expect(loader.getAppendSystemPrompt()).toEqual(["Project addendum"]);
	expect(loader.getAppendSystemPromptSources()).toEqual([expect.objectContaining({ path: append })]);

	const explicit = new ResourceLoader({
		...options,
		systemPrompt: "Literal\nprompt",
		appendSystemPrompt: [".notagent-lite/APPEND_SYSTEM.md", "Another instruction"],
		systemPromptOverride: (base) => base?.toUpperCase(),
	});
	await explicit.reload();
	expect(explicit.getSystemPrompt()).toBe("LITERAL\nPROMPT");
	expect(explicit.getSystemPromptSource()).toBeUndefined();
	expect(explicit.getAppendSystemPrompt()).toEqual(["Project addendum", "Another instruction"]);
	expect(explicit.getAppendSystemPromptSources()).toEqual([
		expect.objectContaining({ path: append, scope: "temporary" }),
	]);
});

test("Adding a prompt does not reread unrelated skill, context or system files", async () => {
	const skillPath = await file("agent/skills/fixture/SKILL.md", skill("fixture", "Original skill"));
	const agentContext = await file("agent/AGENTS.md", "Original context");
	const systemPath = await file("agent/SYSTEM.md", "Original system");
	await file("repo/extra.md", "New prompt");
	const originalPrompt = await file("agent/prompts/original.md", "Original prompt");
	const loader = new ResourceLoader({ cwd: path("repo"), agentDir: path("agent"), homeDir: path("home") });
	await loader.reload();

	await Promise.all([unlink(skillPath), unlink(agentContext), unlink(systemPath), unlink(originalPrompt)]);
	const metadata = { source: "extension", scope: "user", origin: "top-level" } as const;
	const paths = { promptPaths: [{ path: "extra.md", metadata }] };
	await loader.extendResources(paths);
	expect(loader.getPrompts().prompts.map(({ name }) => name)).toEqual(["original", "extra"]);
	expect(loader.getSkills().skills[0]?.description).toBe("Original skill");
	expect(loader.getContextFiles()[0]?.content).toBe("Original context");
	expect(loader.getSystemPrompt()).toBe("Original system");
	await unlink(path("repo", "extra.md"));
	await loader.extendResources(paths);
	expect(loader.getPrompts().prompts.map(({ name }) => name)).toEqual(["original", "extra"]);
});
