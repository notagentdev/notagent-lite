import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getAgentPaths, getProjectPaths, SettingsManager } from "../../src/config/index.ts";

let dir: string;
let cwd: string;
let agent: string;
let global: string;
let project: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "nal-settings-"));
	cwd = join(dir, "project");
	agent = join(dir, "agent");
	global = getAgentPaths(agent).settings;
	project = getProjectPaths(cwd).settings;
	await Promise.all([mkdir(agent), mkdir(getProjectPaths(cwd).dir, { recursive: true })]);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("merges BOM and commented files recursively and keeps runtime overrides above writes and reloads", async () => {
	await writeFile(
		global,
		'\uFEFF// Global\n{"defaultProvider":"global","defaultModel":"https://example.test/*","enabledModels":["one"],"retry":{"maxRetries":4,"provider":{"maxRetries":1,"timeoutMs":30}},"defaultTools":["read","write"]}',
	);
	await writeFile(
		project,
		'{"defaultProvider":"project", /* layer */ "retry":{"provider":{"timeoutMs":60}},"enabledModels":["two"],"defaultTools":["-write","+grep"]}',
	);
	const manager = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(manager.getDefaultModel()).toBe("https://example.test/*");
	expect(manager.getDefaultProvider()).toBe("project");
	expect(manager.getEnabledModels()).toEqual(["two"]);
	expect(manager.getRetrySettings().maxRetries).toBe(4);
	expect(manager.getProviderRetrySettings()).toMatchObject({ maxRetries: 1, timeoutMs: 60 });
	expect(manager.getDefaultTools()).toEqual(["read", "grep"]);

	manager.applyOverrides({ defaultProvider: "runtime", retry: { provider: { maxRetries: 3 } }, defaultTools: [] });
	manager.applyOverrides({ defaultTools: ["+ls"] });
	manager.setDefaultProvider("saved");
	manager.setRetryEnabled(false);
	await manager.flush();
	await manager.reload();
	expect(manager.getDefaultProvider()).toBe("runtime");
	expect(manager.getProviderRetrySettings()).toMatchObject({ maxRetries: 3, timeoutMs: 60 });
	expect(manager.getRetryEnabled()).toBe(false);
	expect(manager.getDefaultTools()).toEqual(["ls"]);
	expect(manager.getGlobalSettings().defaultProvider).toBe("saved");
	expect(manager.getProjectSettings().defaultProvider).toBe("project");
});

it("resolves a defaultTools list of only modifiers against the caller's default tools", () => {
	const modifiers = SettingsManager.inMemory({ defaultTools: ["+codemode", "-edit"] });
	expect(modifiers.getDefaultTools()).toEqual(["read", "bash", "write", "codemode"]);
	expect(modifiers.getDefaultTools(["read", "powershell", "edit", "context_fold"])).toEqual([
		"read",
		"powershell",
		"context_fold",
		"codemode",
	]);
	const plain = SettingsManager.inMemory({ defaultTools: ["read", "+grep"] });
	expect(plain.getDefaultTools(["bash", "context_fold"])).toEqual(["read", "grep"]);
});

it("retains independent concurrent top-level and nested changes from two instances", async () => {
	await writeFile(
		global,
		'{"terminal":{"imageWidthCells":70},"modelThinkingLevels":{"provider/old":"minimal"},"unknown":"preserved"}',
	);
	const first = await SettingsManager.create(cwd, agent);
	const second = await SettingsManager.create(cwd, agent);
	first.setDefaultProvider("provider");
	first.setShowImages(false);
	first.removeModelThinkingLevel("provider", "old");
	second.setDefaultModel("model");
	second.setClearOnShrink(true);
	second.setModelThinkingLevel("provider", "new", "high");
	await Promise.all([first.flush(), second.flush()]);
	expect(JSON.parse(await readFile(global, "utf8"))).toMatchObject({
		defaultProvider: "provider",
		defaultModel: "model",
		terminal: { imageWidthCells: 70, showImages: false, clearOnShrink: true },
		modelThinkingLevels: { "provider/new": "high" },
		unknown: "preserved",
	});
	expect(JSON.parse(await readFile(global, "utf8")).modelThinkingLevels).not.toHaveProperty("provider/old");
});

it("reports parse errors, preserves the original bytes, and resumes writing once the file is repaired", async () => {
	const broken = '{"defaultProvider":';
	await writeFile(global, broken);
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.drainErrors()).toEqual([expect.objectContaining({ scope: "global", path: global })]);
	await expect(manager.flush()).resolves.toBeUndefined();
	manager.setDefaultModel("refused");
	await expect(manager.flush()).rejects.toThrow("global settings");
	expect(await readFile(global, "utf8")).toBe(broken);
	expect(manager.getDefaultModel()).toBeUndefined();
	await writeFile(global, '{"defaultProvider":"fixed"}');
	manager.setDefaultModel("saved");
	await manager.flush();
	expect(manager.getDefaultProvider()).toBe("fixed");
	expect(manager.getDefaultModel()).toBe("saved");

	const externallyBroken = "{} /* unfinished";
	await writeFile(global, externallyBroken);
	manager.setDefaultModel("refused again");
	await expect(manager.flush()).rejects.toThrow("Unterminated settings comment");
	expect(await readFile(global, "utf8")).toBe(externallyBroken);
});

it("loads project settings only while trusted and preserves runtime overrides when trust changes", async () => {
	await writeFile(project, '{"extensions":["./extension.ts"],"defaultModel":"project"}');
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.getProjectSettings()).toEqual({});
	expect(manager.getExtensionPaths()).toEqual([]);
	manager.setProjectExtensionPaths(["./other.ts"]);
	await expect(manager.flush()).rejects.toThrow("trusted project");
	expect(await readFile(project, "utf8")).toContain("./extension.ts");

	manager.applyOverrides({ defaultModel: "runtime" });
	manager.setProjectTrusted(true);
	await manager.flush();
	expect(manager.getExtensionPaths()).toEqual(["./extension.ts"]);
	manager.setProjectExtensionPaths(["./saved.ts"]);
	await manager.flush();
	expect(manager.getExtensionPaths()).toEqual(["./saved.ts"]);
	manager.setProjectTrusted(false);
	expect(manager.getProjectSettings()).toEqual({});
	expect(manager.getExtensionPaths()).toEqual([]);
	expect(manager.getDefaultModel()).toBe("runtime");
});

it("migrates legacy fields and applies typed defaults and per-model settings", () => {
	const manager = SettingsManager.fromStorage({
		withLock(scope, read) {
			read(
				scope === "global"
					? '{"queueMode":"all","websockets":true,"skills":{"enableSkillCommands":false,"customDirectories":["legacy"]},"retry":{"maxDelayMs":1234},"compaction":{"reserveTokens":100,"modelOverrides":{"p/m":{"keepRecentTokens":500}}},"httpIdleTimeoutMs":"disabled"}'
					: undefined,
			);
		},
	});
	expect(manager.getSteeringMode()).toBe("all");
	expect(manager.getTransport()).toBe("websocket");
	expect(manager.getEnableSkillCommands()).toBe(false);
	expect(manager.getSkillPaths()).toEqual(["legacy"]);
	expect(manager.getProviderRetrySettings().maxRetryDelayMs).toBe(1234);
	expect(manager.getHttpIdleTimeoutMs()).toBe(0);
	expect(manager.getCompactionSettings({ provider: "p", id: "m" })).toEqual({
		enabled: true,
		reserveTokens: 100,
		keepRecentTokens: 500,
	});
	expect(manager.getFullscreenWheelScrollLines()).toBe("auto");
});

it("keeps copies of settings and persists the original values", async () => {
	const manager = await SettingsManager.create(cwd, agent);
	const packages = [{ source: "npm:sample", skills: ["one"] }];
	manager.setPackages(packages);
	packages[0]?.skills.push("two");
	const copy = manager.getPackages();
	for (const entry of copy) if (typeof entry !== "string") entry.skills?.push("three");
	expect(manager.getPackages()).toEqual([{ source: "npm:sample", skills: ["one"] }]);
	await manager.flush();
	expect((await SettingsManager.create(cwd, agent)).getPackages()).toEqual([{ source: "npm:sample", skills: ["one"] }]);
});

it("ignores broken project JSON until trust is granted and continues saving valid global settings", async () => {
	const broken = "{ invalid";
	await writeFile(project, broken);
	const manager = await SettingsManager.create(cwd, agent);
	await manager.flush();
	expect(manager.drainErrors()).toEqual([]);
	manager.setProjectTrusted(true);
	await expect(manager.flush()).resolves.toBeUndefined();
	expect(manager.drainErrors()).toEqual([expect.objectContaining({ scope: "project", path: project })]);
	manager.setProjectSkillPaths(["blocked"]);
	manager.setDefaultModel("saved globally");
	await expect(manager.flush()).rejects.toThrow("project settings");
	expect(await readFile(project, "utf8")).toBe(broken);
	expect(JSON.parse(await readFile(global, "utf8"))).toMatchObject({ defaultModel: "saved globally" });
});

it("reports a malformed stored snapshot without failing flush", async () => {
	const manager = SettingsManager.fromStorage({
		withLock(scope, update) {
			update(scope === "global" ? "{ broken" : undefined);
		},
	});
	await expect(manager.flush()).resolves.toBeUndefined();
	expect(manager.drainErrors()).toEqual([
		expect.objectContaining({
			scope: "global",
			error: expect.objectContaining({ message: expect.stringContaining("Unable to load") }),
		}),
	]);
});

it("reports a queued write failure to every concurrent flush caller", async () => {
	const manager = await SettingsManager.create(cwd, agent);
	await writeFile(global, "invalid");
	manager.setDefaultModel("refused");
	await Promise.all([
		expect(manager.flush()).rejects.toThrow("global settings"),
		expect(manager.flush()).rejects.toThrow("global settings"),
	]);
	expect(manager.drainErrors()).toEqual([]);
	await manager.flush();
});

it("Invalid defaultTools entries surface a settings diagnostic and cannot disable tools silently", async () => {
	const corrupt = '{"defaultTools":[1],"futureSetting":{"keep":true}}';
	await writeFile(global, corrupt);
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.getDefaultTools()).toBeUndefined();
	expect(manager.drainErrors()[0]?.error.message).toContain("Invalid defaultTools setting");
	await expect(manager.flush()).resolves.toBeUndefined();
	manager.setTheme("changed");
	await expect(manager.flush()).rejects.toThrow("Invalid defaultTools setting");
	expect(await readFile(global, "utf8")).toBe(corrupt);
});

it("defaults context folding on and validates and saves the global boolean", async () => {
	await writeFile(project, '{"contextFolding":false}');
	const settings = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(settings.getContextFolding()).toBe(true);
	settings.setContextFolding(false);
	await settings.flush();
	expect(JSON.parse(await readFile(global, "utf8"))).toMatchObject({ contextFolding: false });
	expect((await SettingsManager.create(cwd, agent)).getContextFolding()).toBe(false);
	await writeFile(global, '{"contextFolding":"false"}');
	const invalid = await SettingsManager.create(cwd, agent);
	expect(invalid.drainErrors()[0]?.error.message).toContain("contextFolding");
});

it("defaults automatic session naming on and validates and persists the boolean", async () => {
	const settings = await SettingsManager.create(cwd, agent);
	expect(settings.getAutoSessionName()).toBe(true);
	settings.setAutoSessionName(false);
	await settings.flush();
	expect(JSON.parse(await readFile(global, "utf8"))).toMatchObject({ autoSessionName: false });
	expect((await SettingsManager.create(cwd, agent)).getAutoSessionName()).toBe(false);
	await writeFile(global, '{"autoSessionName":"false"}');
	const invalid = await SettingsManager.create(cwd, agent);
	expect(invalid.drainErrors()[0]?.error.message).toContain("autoSessionName");
});

it("defaults the file changes of shell commands on and validates and persists the boolean", async () => {
	const settings = await SettingsManager.create(cwd, agent);
	expect(settings.getShellFileChanges()).toBe(true);
	settings.setShellFileChanges(false);
	await settings.flush();
	expect((await SettingsManager.create(cwd, agent)).getShellFileChanges()).toBe(false);
	await writeFile(global, '{"shellFileChanges":"false"}');
	const invalid = await SettingsManager.create(cwd, agent);
	expect(invalid.drainErrors()[0]?.error.message).toContain("shellFileChanges");
});

it("defaults shell edits off and validates and persists the boolean", async () => {
	const settings = await SettingsManager.create(cwd, agent);
	expect(settings.getShellEdits()).toBe(false);
	settings.setShellEdits(true);
	await settings.flush();
	expect((await SettingsManager.create(cwd, agent)).getShellEdits()).toBe(true);
	await writeFile(global, '{"shellEdits":"true"}');
	const invalid = await SettingsManager.create(cwd, agent);
	expect(invalid.drainErrors()[0]?.error.message).toContain("shellEdits");
});

it("honors a trusted project override for automatic session naming", async () => {
	await writeFile(project, '{"autoSessionName":false}');
	expect((await SettingsManager.create(cwd, agent)).getAutoSessionName()).toBe(true);
	const trusted = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(trusted.getAutoSessionName()).toBe(false);
});

it("defaults to bounded saved history and automatic unfocused notifications", () => {
	const manager = SettingsManager.inMemory();
	expect(manager.getHistorySettings()).toEqual({ persistence: "save-all", maxBytes: 1024 * 1024 });
	expect(manager.getNotificationSettings()).toEqual({ enabled: true, method: "auto", condition: "unfocused" });
});

it("saves both switches and preserves the accompanying method, condition and history limit", async () => {
	await writeFile(
		global,
		JSON.stringify({
			history: { maxBytes: 2048 },
			notifications: { method: "osc777", condition: "always" },
		}),
	);
	const manager = await SettingsManager.create(cwd, agent);
	manager.setHistoryPersistence("none");
	manager.setNotificationsEnabled(false);
	await manager.flush();
	const reloaded = await SettingsManager.create(cwd, agent);
	expect(reloaded.getHistorySettings()).toEqual({ persistence: "none", maxBytes: 2048 });
	expect(reloaded.getNotificationSettings()).toEqual({ enabled: false, method: "osc777", condition: "always" });
});

it.each([
	{ history: { persistence: "sometimes" } },
	{ history: { maxBytes: -1 } },
	{ history: { maxBytes: 0.5 } },
	{ notifications: { enabled: "yes" } },
	{ notifications: { method: "voice" } },
	{ notifications: { condition: "focused" } },
])("rejects invalid history and notification settings (%#)", async (invalid) => {
	await writeFile(global, JSON.stringify(invalid));
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.drainErrors()).toEqual([expect.objectContaining({ scope: "global", path: global })]);
});

it("defaults to regular mode and an automatic terminal replay budget", async () => {
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.getTuiMode()).toBe("regular");
	expect(manager.getTerminalResizeReflowMaxRows()).toBeUndefined();
	await writeFile(global, '{"tuiMode":"fullscreen","terminal":{"resizeReflowMaxRows":42}}');
	await manager.reload();
	expect(manager.getTuiMode()).toBe("fullscreen");
	expect(manager.getTerminalResizeReflowMaxRows()).toBe(42);
	manager.applyOverrides({ terminal: { resizeReflowMaxRows: 0 } });
	expect(manager.getTerminalResizeReflowMaxRows()).toBe(0);
});

it.each([-1, 2.5, Number.MAX_SAFE_INTEGER + 1, "12", null])("rejects an invalid replay budget (%j)", async (budget) => {
	await writeFile(global, JSON.stringify({ terminal: { resizeReflowMaxRows: budget } }));
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.drainErrors()[0]?.error.message).toContain("Invalid terminal setting");
	expect(manager.getTerminalResizeReflowMaxRows()).toBeUndefined();
});

it("defaults every experiment to off and persists each toggle in the layer that supplies it", async () => {
	const defaults = {
		compactPrompt: false,
		unchangedReads: false,
		leanMutations: false,
		shellPreview: false,
		searchPreview: false,
		repeatBreaker: false,
		pruneOutputs: false,
		quietShell: false,
	};
	expect(SettingsManager.inMemory().getExperimentalSettings()).toEqual(defaults);
	await writeFile(project, '{"experimental":{"unchangedReads":true}}');
	const manager = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	manager.setExperimentalFeature("compactPrompt", true);
	manager.setExperimentalFeature("unchangedReads", false);
	await manager.flush();
	expect(JSON.parse(await readFile(global, "utf8"))).toEqual({ experimental: { compactPrompt: true } });
	expect(JSON.parse(await readFile(project, "utf8"))).toEqual({ experimental: { unchangedReads: false } });
	await manager.reload();
	expect(manager.getExperimentalSettings()).toEqual({ ...defaults, compactPrompt: true });
});

it("warns about unknown experimental members and preserves them across global saves", async () => {
	const future = { mode: "auto" };
	await writeFile(global, JSON.stringify({ theme: "dark", experimental: { readPage: future, shellPreview: true } }));
	const manager = await SettingsManager.create(cwd, agent);
	expect(manager.drainErrors()).toEqual([
		expect.objectContaining({
			scope: "global",
			path: global,
			error: expect.objectContaining({ message: expect.stringContaining("Ignoring unknown experimental.readPage") }),
		}),
	]);
	expect(manager.getThemeSetting()).toBe("dark");
	expect(manager.getExperimentalSettings()).toMatchObject({ shellPreview: true });
	expect(manager.getExperimentalSettings()).not.toHaveProperty("readPage");
	manager.setTheme("light");
	manager.setExperimentalFeature("shellPreview", false);
	await manager.flush();
	expect(manager.drainErrors()).toEqual([]);
	expect(JSON.parse(await readFile(global, "utf8"))).toEqual({
		theme: "light",
		experimental: { readPage: future, shellPreview: false },
	});
});

it.each(['{"shellPreview":"true"}', "[]", "null"])(
	"reports invalid experimental settings %s through the settings file diagnostics",
	async (value) => {
		await writeFile(global, `{"experimental":${value}}`);
		const settings = await SettingsManager.create(cwd, agent);
		expect(settings.drainErrors()).toEqual([
			expect.objectContaining({
				scope: "global",
				path: global,
				error: expect.objectContaining({
					message: expect.stringContaining("experimental"),
				}),
			}),
		]);
	},
);
