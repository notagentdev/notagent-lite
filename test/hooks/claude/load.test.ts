import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { type ClaudeHookSources, loadClaudeHooks, loadHooks, recoverClaudeHooks } from "../../../src/hooks/index.ts";
import { workspace } from "../helpers.ts";

const root = workspace();
const agentDir = () => join(root(), "agent");
const cwd = () => join(root(), "project");

async function put(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(value));
}

const group = (command: string, extra: object = {}) => ({
	hooks: { Stop: [{ hooks: [{ type: "command", command }] }] },
	...extra,
});

async function load(sources?: ClaudeHookSources, projectTrusted = true) {
	const result = await loadClaudeHooks({
		agentDir: agentDir(),
		cwd: cwd(),
		projectTrusted,
		sources,
		env: { CLAUDE_CONFIG_DIR: join(root(), "claude") },
	});
	return { ...result, commands: result.config.hooks.map(({ handler }) => "command" in handler && handler.command) };
}

test("Reads our own files always and Claude Code files only when they are switched on", async () => {
	await put(join(agentDir(), "hooks.json"), group("own"));
	await put(join(agentDir(), "settings.json"), group("own-settings"));
	await put(join(cwd(), ".notagent-lite", "hooks.json"), group("project"));
	await put(join(root(), "claude", "settings.json"), group("claude"));
	await put(join(cwd(), ".claude", "settings.json"), group("claude-project"));
	await put(join(cwd(), ".claude", "settings.local.json"), group("claude-local"));
	expect((await load()).commands).toEqual(["own", "own-settings", "project"]);
	expect((await load({ user: true, project: true })).commands).toEqual([
		"claude",
		"own",
		"own-settings",
		"claude-project",
		"claude-local",
		"project",
	]);
	expect((await load({ user: true, project: true }, false)).commands).toEqual(["claude", "own", "own-settings"]);
	expect(await loadHooks({ agentDir: agentDir(), cwd: cwd(), projectTrusted: true })).toEqual({
		hooks: [],
		diagnostics: [],
	});
});

test("disableAllHooks in a Claude Code file leaves our own hooks on", async () => {
	await put(join(agentDir(), "hooks.json"), group("own"));
	await put(join(root(), "claude", "settings.json"), group("claude", { disableAllHooks: true }));
	expect(await load({ user: true })).toMatchObject({
		commands: ["own"],
		config: expect.not.objectContaining({ disabled: true }),
	});
	await put(join(agentDir(), "settings.json"), { disableAllHooks: true });
	expect(await load({ user: true })).toMatchObject({ commands: [], config: { disabled: true } });
});

test("keeps restrictions on a failed read without bringing back hooks from a disabled source", async () => {
	const settings = join(agentDir(), "settings.json");
	await put(settings, group("first", { allowedHttpHookUrls: [], httpHookAllowedEnvVars: ["PORT"] }));
	await put(join(cwd(), ".notagent-lite", "settings.json"), group("project"));
	await put(join(root(), "claude", "settings.json"), group("external"));
	const { config: first } = await load({ user: true });
	await put(settings, group("updated", { allowedHttpHookUrls: [], httpHookAllowedEnvVars: ["OTHER"] }));
	const updated = recoverClaudeHooks((await load({ user: true })).config, first);
	await writeFile(settings, "{");
	const current = recoverClaudeHooks((await load({}, false)).config, updated);
	expect(current.allowedHttpHookUrls).toEqual([]);
	expect(current.httpHookAllowedEnvVars).toEqual(["OTHER"]);
	expect(current.hooks.map(({ handler }) => "command" in handler && handler.command)).toEqual(["updated"]);
});

test("Reads plugin hooks with their directories", async () => {
	const plugin = join(root(), "plugin");
	await put(join(plugin, ".claude-plugin", "plugin.json"), { name: "my plugin" });
	await put(join(plugin, "hooks", "hooks.json"), group("plugin"));
	const { config } = await load({ plugins: [plugin] });
	expect(config.hooks[0]?.origin).toMatchObject({
		kind: "plugin",
		name: "my plugin",
		pluginRoot: plugin,
		pluginData: join(agentDir(), "plugin-data", "my-plugin"),
	});
});

test("Reads the hook files and the inline hooks that a plugin manifest adds", async () => {
	const plugin = join(root(), "plugin");
	const inline = { Stop: [{ hooks: [{ type: "command", command: "inline" }] }] };
	await put(join(plugin, ".claude-plugin", "plugin.json"), {
		name: "p",
		hooks: ["./hooks/hooks.json", "./extra.json", inline],
	});
	await put(join(plugin, "hooks", "hooks.json"), group("default"));
	await put(join(plugin, "extra.json"), group("extra"));
	expect(await load({ plugins: [plugin] })).toMatchObject({
		commands: ["default", "extra", "inline"],
		diagnostics: [],
	});
	await put(join(plugin, "hooks", "hooks.json"), { modules: ["./hooks/x.js"] });
	expect(await load({ plugins: [plugin] })).toMatchObject({ commands: ["extra", "inline"], diagnostics: [] });
});

test("Recovers a plugin file independently, including extra files when a manifest is unreadable", async () => {
	const rootDir = join(root(), "plugin");
	const manifest = join(rootDir, ".claude-plugin", "plugin.json");
	const main = join(rootDir, "hooks", "hooks.json");
	const extra = join(rootDir, "extra.json");
	const sources = { plugins: [rootDir] };
	const commands = (config: Awaited<ReturnType<typeof load>>["config"]) =>
		config.hooks.map(({ handler }) => "command" in handler && handler.command);
	await put(manifest, { name: "demo", hooks: ["extra.json", group("inline")] });
	await put(main, group("main"));
	await put(extra, group("extra"));
	const initial = (await load(sources)).config;
	await writeFile(extra, "{");
	await put(main, group("updated"));
	const partial = recoverClaudeHooks((await load(sources)).config, initial);
	expect(commands(partial)).toEqual(["updated", "extra", "inline"]);
	await writeFile(manifest, "{");
	const retained = recoverClaudeHooks((await load(sources)).config, partial);
	expect(commands(retained)).toEqual(["updated", "extra", "inline"]);
	expect(commands(recoverClaudeHooks((await load()).config, retained))).toEqual([]);
	await put(manifest, { name: "demo" });
	expect(commands(recoverClaudeHooks((await load(sources)).config, retained))).toEqual(["updated"]);
});

test("Reports faults and keeps the valid neighbours", async () => {
	await put(join(agentDir(), "hooks.json"), {
		hooks: {
			Nope: [],
			Setup: [{ hooks: [{ type: "http", url: "http://localhost" }] }],
			Stop: [
				{ hooks: [{ type: "command" }, { type: "command", command: "a", timeout: -1 }] },
				{ matcher: "ignored", hooks: [{ type: "command", command: "ok" }] },
			],
		},
	});
	const { commands, diagnostics } = await load();
	expect(commands).toEqual(["ok"]);
	expect(diagnostics.map(({ message }) => message.split(": ").at(-1))).toEqual([
		'unknown event "Nope"',
		'Setup does not support hooks of type "http"',
		'a Stop hook of type "command" has no command',
		'a Stop hook of type "command" has an invalid timeout',
	]);
});
