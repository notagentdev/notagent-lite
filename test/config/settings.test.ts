import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getAgentPaths, getProjectPaths, SettingsManager } from "../../src/config/index.ts";
import { updateJsonText } from "../../src/config/json-text.ts";
import { posixOnly } from "../platform.ts";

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

it("keeps project plugins local when toggling Claude hooks in a trusted project", async () => {
	await writeFile(global, JSON.stringify({ claudeHooks: { plugins: ["~/personal"] } }));
	await writeFile(project, JSON.stringify({ claudeHooks: { plugins: ["./local"] } }));
	const settings = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	for (const enabled of [true, false]) {
		settings.setClaudeHooks(enabled);
		await settings.flush();
		const switches = { user: enabled, project: enabled };
		expect(settings.getClaudeHooks()).toEqual({ ...switches, plugins: ["./local"] });
		const other = await SettingsManager.create(join(dir, "other"), agent);
		expect(other.getClaudeHooks()).toEqual({ ...switches, plugins: ["~/personal"] });
	}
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

it("defaults automatic folding on, ignores a project value and saves the global boolean", async () => {
	await writeFile(project, '{"automaticFolding":false}');
	const settings = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(settings.getAutomaticFolding()).toBe(true);
	settings.setAutomaticFolding(false);
	await settings.flush();
	expect((await SettingsManager.create(cwd, agent)).getAutomaticFolding()).toBe(false);
	await writeFile(global, '{"automaticFolding":"false"}');
	const invalid = await SettingsManager.create(cwd, agent);
	expect(invalid.drainErrors()[0]?.error.message).toContain("automaticFolding");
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

it("turns on only thenRun and packOutputs by default and persists each toggle in the layer that supplies it", async () => {
	const defaults = {
		compactPrompt: false,
		unchangedReads: false,
		leanMutations: false,
		shellPreview: false,
		searchPreview: false,
		repeatBreaker: false,
		pruneOutputs: false,
		quietShell: false,
		thenRun: true,
		packOutputs: true,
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

posixOnly("requires a symlink, which Windows allows only with a special right").test(
	"writes through a symlinked settings file and keeps its comments",
	async () => {
		const target = join(dir, "dotfiles.json");
		await writeFile(target, '{\n  // my note\n  "theme": "dark", // at night\n  "defaultModel": "old"\n}\n');
		await symlink(target, global);
		const manager = await SettingsManager.create(cwd, agent);
		manager.setDefaultModel("new");
		manager.setShowImages(false);
		await manager.flush();
		expect((await lstat(global)).isSymbolicLink()).toBe(true);
		expect(await readFile(target, "utf8")).toBe(
			'{\n  // my note\n  "theme": "dark", // at night\n  "defaultModel": "new",\n  "terminal": {\n    "showImages": false\n  }\n}\n',
		);
	},
);

it.each([
	["a removed last member", '{\n  "a": 1, // one\n  "b": 2\n}\n', { a: 1 }, '{\n  "a": 1 // one\n}\n'],
	["a removed first member", '{\n  // one\n  "a": 1,\n  "b": 2\n}', { b: 2 }, '{\n  // one\n  "b": 2\n}'],
	["a comment before the comma", '{"a": 1 /* one */, "b": 2}', { b: 2 }, '{ /* one */ "b": 2}'],
	["the only member replaced", '{\n\t// one\n\t"a": 1\n}', { b: [1] }, '{\n\t// one\n\t"b": [\n\t\t1\n\t]\n}'],
	["a member after a comment", '{\r\n  "a": 1 // one\r\n}', { a: 1, b: 2 }, '{\r\n  "a": 1, // one\r\n  "b": 2\r\n}'],
	[
		"a nested one-line object",
		'{"a": {"x": 1}} // one',
		{ a: { x: 1, y: 2 } },
		'{"a": {"x": 1,\n    "y": 2\n  }} // one',
	],
	["an empty object", "{ /* one */ }", { a: 1 }, '{ /* one */\n  "a": 1\n}'],
	[
		"strings with comment marks",
		'{"u": "a//b", "l": [{"k": "/*"}, 1], "a": 1} // one',
		{ u: "a//b", l: [{ k: "/*" }, 1], a: 2 },
		'{"u": "a//b", "l": [{"k": "/*"}, 1], "a": 2} // one',
	],
	["duplicate keys", '{"a": 1, "a": 2} // one', { a: 3 }, '{"a": 3, "a": 3} // one'],
	["no comments", '{"a":1}', { a: 2 }, '{\n  "a": 2\n}\n'],
])("changes only the differing members of a commented JSON text: %s", (_, text, data, expected) => {
	expect(updateJsonText(text, data)).toBe(expected);
});

it("keeps valid global and project choices when unrelated values are invalid", async () => {
	await writeFile(
		global,
		JSON.stringify({
			theme: "light",
			defaultModel: 7,
			experimental: { thenRun: false, quietShell: "yes" },
			retry: { maxRetries: 2, maxDelayMs: "long" },
		}),
	);
	await writeFile(
		project,
		JSON.stringify({ terminal: { showImages: "yes", imageWidthCells: 40 }, experimental: { packOutputs: false } }),
	);
	const manager = await SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(manager.getExperimentalSettings()).toMatchObject({ thenRun: false, packOutputs: false });
	expect(manager.getSettings()).toMatchObject({
		theme: "light",
		terminal: { imageWidthCells: 40 },
		retry: { maxRetries: 2 },
	});
	expect(manager.getDefaultModel()).toBeUndefined();
	const diagnostics = manager.drainErrors().map(({ error }) => error.message);
	for (const key of ["defaultModel", "experimental.quietShell", "retry.maxDelayMs", "terminal.showImages"])
		expect(diagnostics).toContainEqual(expect.stringContaining(key));
});

it("defaults to compact clickable links and preserves other Markdown settings", () => {
	const manager = SettingsManager.inMemory({ markdown: { codeBlockIndent: "    " } });
	expect(manager.getShowLinkUrls()).toBe(false);
	manager.setShowLinkUrls(true);
	expect(manager.getShowLinkUrls()).toBe(true);
	expect(manager.getCodeBlockIndent()).toBe("    ");
});
