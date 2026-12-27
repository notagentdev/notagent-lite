import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, expectTypeOf, it, vi } from "vitest";
import {
	createEventBus,
	createExtensionDiscovery,
	createExtensionLoadScope,
	createNoopUI,
	defineTool,
	discoverAndLoadExtensions,
	type ExtensionAPI,
	emitProjectTrustEvent,
	type InlineExtension,
	loadExtensions,
	preloadProjectTrustExtensions,
	wrapRegisteredTools,
} from "../../src/extensions/index.ts";
import { type ModelRegistryContract, ModelRuntime } from "../../src/models/index.ts";
import { createBuiltinTheme } from "../../src/ui/index.ts";
import { bindHost, codingAgentEntry, theme } from "./host-fixture.ts";

const cwd = process.cwd();
const noop = async () => undefined;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function inline(...inlineExtensions: InlineExtension[]) {
	return loadExtensions([], { cwd, codingAgentEntry, inlineExtensions });
}

async function temporary(test: (directory: string) => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), "nal-ext-"));
	try {
		await test(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function save(base: string, path: string, text: string) {
	const destination = join(base, path);
	await mkdir(dirname(destination), { recursive: true });
	await writeFile(destination, text);
	return destination;
}

const empty = "export default function (pi) { pi.on('agent_start', () => {}); }";

it("discovers exact precedence, prefers manifests and index.ts, and reuses the pre-trust filesystem pass", async () => {
	await temporary(async (base) => {
		const project = join(base, "project");
		const agentDir = join(base, "agent");
		const cli = await save(project, "cli/index.ts", empty);
		const configured = await save(base, "settings/z.ts", empty);
		const trustedConfigured = await save(base, "settings/trusted.ts", empty);
		const projectEntry = await save(project, ".notagent-lite/extensions/01.ts", empty);
		await save(project, ".notagent-lite/extensions/.gitignore", "ignored.ts\nignored-dir/\n");
		await save(project, ".notagent-lite/extensions/ignored.ts", empty);
		await save(project, ".notagent-lite/extensions/ignored-dir/index.ts", empty);
		await save(project, ".notagent-lite/extensions/.hidden.ts", empty);
		await save(project, ".notagent-lite/extensions/node_modules/ignore/index.ts", empty);
		await save(project, ".notagent-lite/extensions/package/package.json", '{"pi":{"extensions":["src/main.ts"]}}');
		await save(project, ".notagent-lite/extensions/package/index.ts", empty);
		const manifest = await save(project, ".notagent-lite/extensions/package/src/main.ts", empty);
		const global = await save(agentDir, "extensions/global.ts", empty);
		await save(project, ".pi/extensions/project.ts", empty);
		await symlink(
			dirname(cli),
			join(agentDir, "extensions", "duplicate"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const discovery = createExtensionDiscovery({
			cwd: project,
			agentDir,
			cliPaths: ["cli"],
			settingsPaths: [
				{ path: "z.ts", baseDir: dirname(configured) },
				{ path: trustedConfigured, requiresTrust: true },
			],
		});
		const pre = await discovery.discover(false);
		expect(pre.errors).toEqual([]);
		expect(pre.entries.map(({ path }) => path)).toEqual([cli, configured, global]);
		await save(agentDir, "extensions/added.ts", empty);
		const post = await discovery.discover(true);
		expect(post.errors).toEqual([]);
		expect(post.entries.map(({ path }) => path)).toEqual([
			cli,
			projectEntry,
			manifest,
			configured,
			trustedConfigured,
			global,
		]);
		expect(post.entries[0]?.resolvedPath).toBe(await realpath(cli));
		const explicitOnly = createExtensionDiscovery({
			cwd: project,
			agentDir,
			cliPaths: [cli],
			noExtensions: true,
		});
		expect((await explicitOnly.discover(true)).entries.map(({ path }) => path)).toEqual([cli]);
	});
});

it("shares helper evaluation within a Jiti pass and isolates independent generations and bad factories", async () => {
	await temporary(async (directory) => {
		const helper = await save(directory, "support/library.ts", "let count = 0; export const next = () => ++count;");
		const first = await save(
			directory,
			"first.ts",
			`import { next } from "./support/library.ts"; export default (pi) => pi.registerFlag("first", { type: "string", default: String(next()) });`,
		);
		const second = await save(
			directory,
			"second.js",
			`import { next } from "./support/library.ts"; export default (pi) => pi.registerFlag("second", { type: "string", default: String(next()) });`,
		);
		const invalid = await save(directory, "invalid.ts", "export default 42;");
		const failed = await save(
			directory,
			"failed.ts",
			"export default (pi) => { pi.registerFlag('leak', { type: 'boolean', default: true }); throw new Error('factory failed'); };",
		);
		await save(directory, "esm-helper.cjs", "module.exports = () => 'commonjs';");
		const commonjs = await save(
			directory,
			"commonjs.ts",
			`import helper from "./esm-helper.cjs"; export default (pi) => pi.registerFlag("commonjs", { type: "string", default: helper() });`,
		);
		const discovery = createExtensionDiscovery({
			cwd: directory,
			agentDir: directory,
			cliPaths: [first, invalid, failed, second, commonjs],
			noExtensions: true,
		});
		const { entries } = await discovery.discover(false);
		const options = { cwd: directory, codingAgentEntry };
		const old = await loadExtensions(entries, options);
		expect(old.errors.map(({ path, error }) => [relative(directory, path), error])).toEqual([
			["invalid.ts", expect.stringContaining("valid factory function")],
			["failed.ts", "factory failed"],
		]);
		expect([...old.runtime.flagValues]).toEqual([
			["first", "1"],
			["second", "2"],
			["commonjs", "commonjs"],
		]);
		await writeFile(helper, "let count = 10; export const next = () => ++count;");
		const replacement = await loadExtensions(entries, options);
		expect([...replacement.runtime.flagValues]).toEqual([
			["first", "11"],
			["second", "12"],
			["commonjs", "commonjs"],
		]);
		old.runtime.assertActive();
		old.runtime.invalidate();
		expect(() => old.runtime.assertActive()).toThrow("stale");
		replacement.runtime.assertActive();
	});
});

it("discards all registrations from failed and replaced factories before publishing", async () => {
	const callback = vi.fn();
	const emitted = vi.fn();
	const bus = createEventBus();
	bus.on("emitted", emitted);
	const loaded = await loadExtensions([], {
		cwd,
		codingAgentEntry,
		eventBus: bus,
		inlineExtensions: [
			{
				name: "replaceable",
				replaceable: true,
				factory(pi) {
					pi.registerCommand("same", { handler: noop });
					pi.events.on("work", callback);
					pi.events.emit("emitted", "replaced");
					pi.registerProvider("never", { baseUrl: "https://example.invalid" });
					pi.registerMcpServer("survivor", { command: "ignored" });
				},
			},
			{
				name: "failing",
				factory(pi) {
					pi.on("agent_start", callback);
					pi.registerFlag("ghost", { type: "boolean", default: true });
					pi.registerProvider("lost", { baseUrl: "https://example.invalid" });
					pi.events.on("work", callback);
					pi.events.emit("emitted", "failed");
					pi.registerMcpServer("foo-bar", { command: "ignored" });
					pi.registerMcpServer("foo_bar", { command: "ignored" });
				},
			},
			{
				name: "winner",
				factory(pi) {
					pi.registerCommand("same", { handler: noop });
					pi.registerMcpServer("survivor", { command: "shared" });
					expect(pi.getMcpServers().map(({ name }) => name)).toEqual(["survivor"]);
				},
			},
		],
	});
	expect(loaded.errors).toMatchObject([
		{ path: "<inline:failing>", error: expect.stringContaining("conflicts with registered server") },
	]);
	const runner = await bindHost(loaded, cwd);
	expect(runner.getExtensionPaths()).toEqual(["<inline:winner>"]);
	expect(runner.getModelRegistry().getRegisteredProviderIds()).toEqual([]);
	expect(runner.getFlags().has("ghost")).toBe(false);
	expect(loaded.runtime.mcpServers.list()).toMatchObject([{ name: "survivor", config: { command: "shared" } }]);
	bus.emit("work", null);
	await runner.emit({ type: "agent_start" });
	expect(callback).not.toHaveBeenCalled();
	expect(emitted).not.toHaveBeenCalled();
});

it("isolates throwing and rejecting bus listeners and removes their subscriptions at invalidation", async () => {
	const bus = createEventBus();
	const external = vi.fn();
	bus.on("event", external);
	const handled = vi.fn();
	const loaded = await loadExtensions([], {
		cwd,
		codingAgentEntry,
		eventBus: bus,
		inlineExtensions: [
			(pi) => {
				const removed = pi.events.on("event", () => {
					throw new Error("removed");
				});
				removed();
				removed();
				pi.events.on("event", () => {
					throw new Error("sync");
				});
				pi.events.on("event", async () => {
					throw new Error("async");
				});
				pi.events.on("event", handled);
			},
		],
	});
	const runner = await bindHost(loaded, cwd);
	const errors = vi.fn();
	runner.onError(errors);
	bus.emit("event", 1);
	await flush();
	expect(errors.mock.calls.map(([error]) => error)).toMatchObject([
		{ extensionPath: "<inline:1>", event: "events:event", error: "sync" },
		{ extensionPath: "<inline:1>", event: "events:event", error: "async" },
	]);
	expect(handled).toHaveBeenCalledExactlyOnceWith(1);
	runner.invalidate();
	bus.emit("event", 2);
	expect(handled).toHaveBeenCalledTimes(1);
	expect(external.mock.calls).toEqual([[1], [2]]);
});

function tool(name: string, label = name) {
	return defineTool({
		name,
		label,
		description: label,
		parameters: Type.Object({}),
		async execute() {
			return { content: [], details: undefined };
		},
	});
}

it("resolves tool, command, shortcut, flag and renderer collisions in registration order", async () => {
	const markdownContext = { messageType: "user" as const, isStreaming: false, availableWidth: 20 };
	const firstRenderer = vi.fn();
	const secondRenderer = vi.fn();
	const flags: (string | boolean | undefined)[] = [];
	let first: ExtensionAPI | undefined;
	let second: ExtensionAPI | undefined;
	const loaded = await inline(
		(pi) => {
			first = pi;
			pi.registerTool(tool("shared", "first version"));
			pi.registerTool(tool("shared", "replacement"));
			pi.registerCommand("shared:1", { handler: noop });
			pi.registerCommand("shared", { handler: noop });
			pi.registerFlag("default", { type: "string", default: "first" });
			pi.registerShortcut("ctrl+p", { description: "first", handler: noop });
			pi.registerShortcut("ctrl+x", { handler: noop });
			pi.registerMessageRenderer("item", firstRenderer);
			pi.registerEntryRenderer("item", firstRenderer);
			pi.registerMarkdownTransformer((text) => `${text}1`);
			pi.registerToolRenderer((name, next) => (name === "shared" ? { ...next(), renderShell: "self" } : next()));
		},
		(pi) => {
			second = pi;
			pi.registerTool(tool("shared", "loser"));
			pi.registerCommand("shared", { handler: noop });
			pi.registerFlag("default", { type: "string", default: "second" });
			flags.push(pi.getFlag("default"));
			pi.registerShortcut("ctrl+p", { description: "second", handler: noop });
			pi.registerMessageRenderer("item", secondRenderer);
			pi.registerEntryRenderer("item", secondRenderer);
			pi.registerMarkdownTransformer((text) => `${text}2`);
			pi.registerToolRenderer((name, next) => ({ ...next(), renderCall: secondRenderer }));
		},
	);
	expect(loaded.errors).toEqual([]);
	const refreshTools = vi.fn();
	const runner = await bindHost(loaded, cwd, { refreshTools });
	expect(runner.getToolDefinition("shared")?.label).toBe("replacement");
	expect(runner.getRegisteredCommands().map(({ invocationName }) => invocationName)).toEqual([
		"shared:1",
		"shared:2",
		"shared:3",
	]);
	expect(runner.getFlags().get("default")?.extensionPath).toBe("<inline:1>");
	expect(flags).toEqual(["first"]);
	expect(second?.getFlag("default")).toBe("first");
	expect(second?.getFlag("never")).toBeUndefined();
	runner.setFlagValue("default", "configured");
	expect(first?.getFlag("default")).toBe("configured");
	const shortcuts = runner.getShortcuts({ "app.interrupt": "ctrl+x" });
	expect([...shortcuts]).toMatchObject([["ctrl+p", { description: "first" }]]);
	expect(runner.getShortcutDiagnostics()).toHaveLength(2);
	runner.getMessageRenderer("item")?.(
		{ role: "custom", customType: "item", display: true, content: "", timestamp: 0 },
		{ expanded: false, outputPad: 0, keyHint: () => "", keyText: () => "" },
		theme,
	);
	runner.getEntryRenderer("item")?.(
		{ type: "custom", id: "id", parentId: null, timestamp: "", customType: "item" },
		{ expanded: false, keyHint: () => "", keyText: () => "" },
		theme,
	);
	expect(firstRenderer).toHaveBeenCalledTimes(2);
	expect(secondRenderer).not.toHaveBeenCalled();
	expect(runner.getMarkdownTransformers().reduce((text, transform) => transform(text, markdownContext), "x")).toBe(
		"x12",
	);
	expect(runner.getMarkdownTransformers()[0]?.("x", { ...markdownContext, messageType: "summary" })).toBe("x");
	expect(runner.resolveToolRenderers("shared", () => undefined)).toEqual({
		renderShell: "self",
		renderCall: secondRenderer,
	});
	first?.registerTool(tool("new"));
	first?.registerTool(tool("another"));
	expect(runner.getToolDefinition("another")).toBeDefined();
	await flush();
	expect(refreshTools).toHaveBeenCalledTimes(1);
});

it("revokes captured API, context, replaced-session and UI functions while a replacement remains usable", async () => {
	let captured: ExtensionAPI | undefined;
	const old = await inline((pi) => {
		captured = pi;
		expect(() => pi.getSessionName()).toThrow("not initialized");
	});
	const oldHost = await bindHost(old, cwd, { getSessionName: () => "old" });
	const next = await inline();
	const newHost = await bindHost(next, cwd, { getSessionName: () => "new" });
	const ctx = oldHost.createContext();
	const before = ctx.ui.getEditorText;
	expect(await ctx.ui.confirm("Confirm", "Text")).toBe(false);
	expect(await ctx.ui.select("Pick", [])).toBeUndefined();
	expect(
		await ctx.ui.custom(() => {
			throw new Error("headless factory ran");
		}),
	).toBeUndefined();
	expect(ctx.hasUI).toBe(false);
	expect(ctx.ui.getEditorText()).toBe("");
	const notify = vi.fn();
	let liveTheme = theme;
	const ui = Object.defineProperty(createNoopUI(), "theme", { get: () => liveTheme });
	ui.notify = notify;
	oldHost.setUIContext(ui, "rpc");
	const disposeTerminalInput = vi.fn();
	ui.onTerminalInput = () => disposeTerminalInput;
	const unsubscribe = ctx.ui.onTerminalInput(() => undefined);
	const capturedNotify = ctx.ui.notify;
	capturedNotify("before");
	expect(ctx.ui.theme).toBe(theme);
	liveTheme = createBuiltinTheme("light", "truecolor");
	expect(ctx.ui.theme).toBe(liveTheme);
	expect(captured?.getSessionName()).toBe("old");
	const sendMessage = oldHost.createReplacedSessionContext(noop, noop).sendMessage;
	const command = oldHost.createCommandContext().waitForIdle;
	const toolContext = oldHost.createToolContext("nested", undefined);
	const callTool = toolContext.executeTool;
	oldHost.invalidate();
	expect(disposeTerminalInput).toHaveBeenCalledExactlyOnceWith();
	expect(unsubscribe).toThrow("stale");
	expect(() => captured?.getSessionName()).toThrow("stale");
	expect(() => captured?.events.emit("event", null)).toThrow("stale");
	expect(() => ctx.ui).toThrow("stale");
	expect(() => capturedNotify("after")).toThrow("stale");
	expect(before).toThrow("stale");
	expect(command).toThrow("stale");
	expect(() => callTool("read", {})).toThrow("stale");
	expect(() => sendMessage({ customType: "one", display: true, content: "text" })).toThrow("stale");
	expect(newHost.createContext().isIdle()).toBe(true);
	expect(notify).toHaveBeenCalledExactlyOnceWith("before");
});

it("emits one outer prompt pair for overlapping dialogs and reports later MCP registry changes", async () => {
	const events: string[] = [];
	const servers: string[][] = [];
	let owner: ExtensionAPI | undefined;
	const loaded = await inline((pi) => {
		owner = pi;
		pi.on("ui_prompt_start", ({ title }) => {
			events.push(`start:${title}`);
		});
		pi.on("ui_prompt_end", ({ title }) => {
			events.push(`end:${title}`);
		});
		pi.on("mcp_servers_change", (event) => {
			servers.push(event.servers.map(({ name }) => name));
		});
	});
	const runner = await bindHost(loaded, cwd);
	const first = Promise.withResolvers<boolean>();
	const second = Promise.withResolvers<string | undefined>();
	runner.setUIContext(
		{ ...createNoopUI(() => theme), confirm: () => first.promise, input: () => second.promise },
		"rpc",
	);
	const ui = runner.getUIContext();
	const pending = ui.confirm("outer", "");
	const inner = ui.input("inner");
	await flush();
	expect(events).toEqual(["start:outer"]);
	first.resolve(true);
	await pending;
	expect(events).toEqual(["start:outer"]);
	second.resolve("text");
	await inner;
	await flush();
	expect(events).toEqual(["start:outer", "end:outer"]);
	owner?.registerMcpServer("remote", { url: "https://example.invalid", headers: { "X-Test": "yes" } });
	owner?.unregisterMcpServer("remote");
	expect(servers).toEqual([["remote"], []]);
});

it("runs direct argv with captured output, command failures, cancellation and byte limits", async () => {
	let api: ExtensionAPI | undefined;
	await inline((pi) => {
		api = pi;
	});
	if (!api) throw new Error("Missing loaded API");
	expect(
		await api.exec(process.execPath, [
			"-e",
			"process.stdout.write(process.argv[1]); process.stderr.write('err');",
			"a & b",
		]),
	).toEqual({ stdout: "a & b", stderr: "err", code: 0, killed: false, truncated: false });
	expect(await api.exec("notagent-lite-test-nonexistent-command-012345", [])).toMatchObject({
		code: 1,
		killed: false,
		truncated: false,
	});
	expect(
		await api.exec(process.execPath, ["-e", "process.stdout.write('abcdefgh'); setInterval(() => {}, 1000)"], {
			maxBuffer: 3,
		}),
	).toMatchObject({ stdout: "abc", killed: true, truncated: true });
	expect(
		await api.exec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: AbortSignal.abort() }),
	).toMatchObject({ code: expect.any(Number), killed: true });
	await expect(api.exec(process.execPath, [], { maxBuffer: -1 })).rejects.toThrow("Invalid capture byte limit");
});

it("reports malformed and cyclic manifests while discovering their valid siblings", async () => {
	await temporary(async (cwd) => {
		const bad = await save(cwd, "extensions/bad/package.json", "{ invalid");
		const cycle = await save(cwd, "extensions/cycle/package.json", '{"pi":{"extensions":["."]}}');
		const good = await save(cwd, "extensions/good.ts", empty);
		const globMatch = await save(cwd, "extensions/manifest/nested/main.ts", empty);
		await save(cwd, "extensions/manifest/package.json", '{"pi":{"extensions":["nested/*.ts"]}}');
		const discovery = createExtensionDiscovery({ cwd, agentDir: cwd, noExtensions: true, cliPaths: ["extensions"] });
		const first = await discovery.discover(false);
		expect(first.entries.map(({ path }) => path)).toEqual([good, globMatch]);
		expect(first.errors).toMatchObject([
			{ path: dirname(bad), error: expect.any(String) },
			{ path: dirname(cycle), error: expect.stringContaining("Circular extension manifest") },
		]);
		await save(cwd, "extensions/manifest/nested/after.ts", empty);
		expect(await discovery.discover(true)).toEqual(first);
	});
});

it("allows explicit built-ins when automatic discovery is disabled and skips them during trust bootstrap", async () => {
	const available: InlineExtension[] = [
		{
			name: "explicit",
			builtin: true,
			factory: (pi) => {
				pi.on("agent_start", () => undefined);
			},
		},
		{
			name: "auto",
			builtin: true,
			factory: (pi) => {
				pi.on("agent_start", () => undefined);
			},
		},
	];
	const options = {
		cwd,
		agentDir: cwd,
		cliPaths: ["builtin:explicit", "builtin:missing"],
		trusted: false,
		codingAgentEntry,
		noExtensions: true,
		inlineExtensions: available,
	};
	const pre = await discoverAndLoadExtensions({ ...options, preTrust: true });
	expect(pre.extensions).toEqual([]);
	const loaded = await discoverAndLoadExtensions(options);
	expect(loaded.extensions.map(({ path }) => path)).toEqual(["builtin:explicit"]);
	expect(loaded.errors).toMatchObject([
		{ path: "builtin:missing", error: expect.stringContaining("Unknown built-in") },
	]);
	expect((await bindHost(loaded, cwd)).getExtensionPaths()).toEqual([]);
});

it("retains bootstrap factories and errors while giving project registrations their final precedence", async () => {
	await temporary(async (directory) => {
		const agentDir = join(directory, "agent");
		const project = join(directory, "project");
		await save(
			agentDir,
			"extensions/user.ts",
			`
			let activations = 0;
			export default function (pi) {
				pi.registerFlag("activation", { type: "string", default: String(++activations) });
				pi.registerFlag("shared", { type: "string", default: "user" });
				pi.on("project_trust", () => ({ trusted: pi.getFlag("shared") === "user" ? "yes" : "no" }));
			}
		`,
		);
		await save(
			project,
			".notagent-lite/extensions/project.ts",
			`
			export default function (pi) {
				pi.registerFlag("shared", { type: "string", default: "project" });
			}
		`,
		);
		const failing = vi.fn(() => {
			throw new Error("factory failed in bootstrap");
		});
		const scope = createExtensionLoadScope();
		const options = {
			cwd: project,
			agentDir,
			codingAgentEntry,
			scope,
			inlineExtensions: [failing],
		};
		const discovery = scope.discover(options);
		const bootstrap = await discovery.discover(false);
		const pre = await preloadProjectTrustExtensions(bootstrap.entries, options, new AbortController().signal);
		try {
			expect(pre.extensions.map(({ sourceInfo }) => sourceInfo.scope)).toEqual(["user"]);
			const trust = await emitProjectTrustEvent(
				pre,
				{ type: "project_trust", cwd: project },
				{ cwd: project, mode: "print", hasUI: false, ui: createNoopUI() },
			);
			expect(trust).toEqual({ result: { trusted: "yes" }, errors: [] });
			const { entries } = await discovery.discover(true);
			const final = await pre.load(entries);
			expect(final.runtime).toBe(pre.runtime);
			expect(final.extensions[1]).toBe(pre.extensions[0]);
			expect(final.extensions.map(({ sourceInfo }) => sourceInfo.scope)).toEqual(["project", "user"]);
			expect(final.runtime.flagValues.get("activation")).toBe("1");
			expect(final.runtime.flagValues.get("shared")).toBe("project");
			expect(final.errors.map(({ error }) => error)).toEqual(["factory failed in bootstrap"]);
			expect(failing).toHaveBeenCalledOnce();
		} finally {
			pre.invalidate();
		}
	});
});

it("uses the first flag declaration even when a later owner supplies the only default", async () => {
	const reads: unknown[] = [];
	const loaded = await inline(
		(pi) => pi.registerFlag("shared", { type: "string" }),
		(pi) => {
			pi.registerFlag("shared", { type: "string", default: "second" });
			reads.push(pi.getFlag("shared"));
			pi.on("agent_start", () => {
				reads.push(pi.getFlag("shared"));
			});
		},
	);
	const runner = await bindHost(loaded, cwd);
	await runner.emit({ type: "agent_start" });
	expect(reads).toEqual([undefined, undefined]);
	expect(runner.getFlagValues().has("shared")).toBe(false);
});

it("promotes a waiting provider without leaking the outgoing owner's configuration", async () => {
	let removeFirst: (() => void) | undefined;
	let removeSecond: (() => void) | undefined;
	const loaded = await inline(
		(pi) => {
			pi.registerProvider("shared", { baseUrl: "https://first.invalid" });
			pi.registerProvider("shared", { headers: { "X-First": "one" } });
			removeFirst = () => pi.unregisterProvider("shared");
		},
		(pi) => {
			pi.registerProvider("shared", { baseUrl: "https://second.invalid" });
			removeSecond = () => pi.unregisterProvider("shared");
		},
	);
	expect(loaded.runtime.pendingProviderRegistrations).toMatchObject([
		{
			name: "shared",
			config: {
				baseUrl: "https://first.invalid",
				headers: { "X-First": "one" },
			},
		},
	]);
	const runner = await bindHost(loaded, cwd);
	const registry = runner.getModelRegistry();
	expect(loaded.runtime.pendingProviderRegistrations).toEqual([]);
	expect(registry.getRegisteredProviderConfig("shared")).toEqual({
		baseUrl: "https://first.invalid",
		headers: { "X-First": "one" },
	});
	removeFirst?.();
	expect(registry.getRegisteredProviderConfig("shared")).toEqual({ baseUrl: "https://second.invalid" });
	removeSecond?.();
	expect(registry.getRegisteredProviderConfig("shared")).toBeUndefined();
});

it("validates MCP transports, rejects foreign owners, and returns copies of registered configuration", async () => {
	let first: ExtensionAPI | undefined;
	let second: ExtensionAPI | undefined;
	const config = { command: "stdio-server", args: ["one"], env: { NAME: "original" } };
	const loaded = await inline(
		(pi) => {
			first = pi;
			pi.registerMcpServer("stdio", config);
		},
		(pi) => {
			second = pi;
		},
	);
	expect(loaded.errors).toEqual([]);
	config.args.push("changed");
	const result = first?.getMcpServers()[0];
	expect(result).toMatchObject({ name: "stdio", extensionPath: "<inline:1>", config: { args: ["one"] } });
	if (result && "args" in result.config) result.config.args?.push("second change");
	second?.unregisterMcpServer("stdio");
	expect(first?.getMcpServers()[0]?.config).toEqual({
		command: "stdio-server",
		args: ["one"],
		env: { NAME: "original" },
	});
	expect(() => second?.registerMcpServer("stdio", { command: "replacement" })).toThrow(
		'already registered by extension "<inline:1>"',
	);
	expect(() =>
		second?.registerMcpServer("remote", { url: "http://example.invalid", auth: { provider: "provider" } }),
	).toThrow("headers and authentication require HTTPS or a loopback HTTP URL");
	expect(() =>
		second?.registerMcpServer("remote", {
			url: "https://example.invalid",
			oauth: { callbackUrl: "http://localhost:8000/callback", callbackPort: 8001 },
		}),
	).toThrow("different ports");
	expect(() => second?.registerMcpServer("bad name", { command: "invalid" })).toThrow("invalid server name");
	first?.registerMcpServer("stdio", { command: "replacement" });
	expect(first?.getMcpServers()[0]?.config).toEqual({ command: "replacement" });
});

it("attributes fire-and-forget message failures to the extension", async () => {
	let api: ExtensionAPI | undefined;
	const loaded = await inline((pi) => {
		api = pi;
	});
	const runner = await bindHost(loaded, cwd, {
		sendMessage: async () => {
			throw new Error("message failed");
		},
	});
	const errors = vi.fn();
	runner.onError(errors);
	api?.sendMessage({ customType: "custom", display: true, content: "message" });
	await flush();
	expect(errors).toHaveBeenCalledWith(
		expect.objectContaining({
			extensionPath: "<inline:1>",
			event: "send_message",
			error: "message failed",
		}),
	);
});

it("delivers factory bus events locally and publishes them once after a successful load", async () => {
	const bus = createEventBus();
	const external = vi.fn();
	const own = vi.fn();
	bus.on("ready", external);
	const loaded = await loadExtensions([], {
		cwd,
		codingAgentEntry,
		eventBus: bus,
		inlineExtensions: [
			async (pi) => {
				pi.events.on("ready", own);
				pi.events.emit("ready", "value");
				expect(own).toHaveBeenCalledExactlyOnceWith("value");
				expect(external).not.toHaveBeenCalled();
			},
		],
	});
	expect(loaded.errors).toEqual([]);
	expect(own).toHaveBeenCalledTimes(1);
	expect(external).toHaveBeenCalledExactlyOnceWith("value");
	loaded.runtime.invalidate();
});

it("Invalid provider registration rolls back its factory and leaves a valid lower-priority owner eligible", async () => {
	const faux = fauxProvider({ provider: "shared" });
	const listener = vi.fn();
	const eventListener = vi.fn();
	const loaded = await inline(
		(pi) => {
			pi.registerCommand("discarded", { handler: noop });
			pi.on("agent_start", listener);
			pi.events.on("test", eventListener);
			pi.registerProvider("valid-but-discarded", { baseUrl: "https://discarded.invalid" });
			pi.registerProvider("shared", { streamSimple: faux.provider.streamSimple });
		},
		(pi) => {
			pi.registerProvider(faux.provider);
			pi.events.emit("test", {});
		},
	);
	expect(loaded.errors).toMatchObject([{ path: "<inline:1>", error: expect.stringContaining("requires api") }]);
	const runner = await bindHost(loaded, cwd);
	await runner.emit({ type: "agent_start" });
	expect(listener).not.toHaveBeenCalled();
	expect(eventListener).not.toHaveBeenCalled();
	expect(runner.getModelRegistry().getRegisteredProviderIds()).toEqual(["shared"]);
	expect(runner.getModelRegistry().getRegisteredNativeProvider("shared")).toBe(faux.provider);
	expect(loaded.extensions.every(({ commands }) => !commands.has("discarded"))).toBe(true);
});

it("A captured registry method is revoked and cannot remove another owner's provider", async () => {
	const capture = Promise.withResolvers<ModelRegistryContract>();
	const loaded = await inline(
		(pi) => {
			pi.registerProvider("shared", { name: "First" });
			pi.on("agent_start", (event, ctx) => {
				ctx.modelRegistry.registerProvider("shared", { name: event.type });
				capture.resolve(ctx.modelRegistry);
			});
		},
		(pi) => {
			pi.on("agent_start", ({ type }, ctx) => {
				expect(type).toBe("agent_start");
				ctx.modelRegistry.unregisterProvider("shared");
			});
		},
	);
	const runner = await bindHost(loaded, cwd);
	await runner.emit({ type: "agent_start" });
	const registry = await capture.promise;
	const underlying = runner.getModelRegistry();
	expect(underlying.getRegisteredProviderConfig("shared")?.name).toBe("agent_start");
	const methodNames = [
		"refresh",
		"getError",
		"getAll",
		"getAvailable",
		"find",
		"findOfType",
		"hasConfiguredAuth",
		"getApiKeyAndHeaders",
		"getProviderAuthStatus",
		"getProvider",
		"stream",
		"streamSimple",
		"complete",
		"getModelsOfType",
		"getAvailableOfType",
		"getModelOfType",
		"classify",
		"generateImages",
		"getProviderDisplayName",
		"getProviderAuth",
		"getApiKeyForProvider",
		"isUsingOAuth",
		"registerProvider",
		"unregisterProvider",
		"registerVirtualModel",
		"unregisterVirtualModel",
		"getRegisteredProviderConfig",
		"getRegisteredNativeProvider",
		"getRegisteredProviderIds",
	] as const;
	expectTypeOf<(typeof methodNames)[number]>().toEqualTypeOf<keyof ModelRegistryContract>();
	const underlyingMembers = [
		...Object.getOwnPropertyNames(underlying),
		...Object.getOwnPropertyNames(Object.getPrototypeOf(underlying)).filter((name) => name !== "constructor"),
	];
	expect(underlyingMembers.sort()).toEqual([...methodNames].sort());
	expect(Object.keys(registry).sort()).toEqual([...methodNames].sort());
	const captured = methodNames.map((name) => ({ name, method: registry[name] }));
	runner.invalidate();
	for (const { name, method } of captured) {
		expect(() => registry[name], name).toThrow("stale");
		expect(method, name).toThrow("stale");
	}
});

it("A sequence of async registrations only wraps changed definitions", async () => {
	const first = vi.fn(() => "first");
	const tool = (name: string, description: () => string) =>
		defineTool({
			name,
			label: name,
			get description() {
				return description();
			},
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		});
	const loaded = await inline((pi) => {
		pi.registerTool(tool("original", first));
		pi.on("agent_start", async () => {
			await Promise.resolve();
			pi.registerTool(tool("second", () => "second"));
			await Promise.resolve();
			pi.registerTool(tool("third", () => "third"));
		});
	});
	const refreshTools = vi.fn((): void => {
		wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
	});
	const runner = await bindHost(loaded, cwd, { refreshTools });
	const [original] = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
	first.mockClear();
	await runner.emit({ type: "agent_start" });
	const all = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
	expect(all.map(({ name }) => name)).toEqual(["original", "second", "third"]);
	expect(all[0]).toBe(original);
	expect(first).not.toHaveBeenCalled();
	expect(refreshTools).toHaveBeenCalledTimes(2);
});

it("A configured project extension wins a collision with its auto-discovered peer", async () => {
	await temporary(async (base) => {
		const auto = 'export default (pi) => pi.registerFlag("winner", { type: "string", default: "auto" });';
		const configured = 'export default (pi) => pi.registerFlag("winner", { type: "string", default: "configured" });';
		await save(base, ".notagent-lite/extensions/auto.ts", auto);
		const path = await save(base, "configured.ts", configured);
		const loaded = await discoverAndLoadExtensions({
			cwd: base,
			agentDir: join(base, "agent"),
			codingAgentEntry,
			trusted: true,
			settingsPaths: [
				{
					path,
					sourceInfo: { path, source: "settings", scope: "project", origin: "top-level" },
				},
			],
		});
		expect(loaded.errors).toEqual([]);
		const runner = await bindHost(loaded, base);
		expect(runner.getFlags().get("winner")?.default).toBe("configured");
	});
});

it("Validates virtual models against the session catalog before publishing their owner", async () => {
	const faux = fauxProvider({ provider: "physical" });
	const physical = faux.getModel();
	const modelRuntime = await ModelRuntime.create({ providerFactories: { physical: () => faux.provider } });
	const loaded = await loadExtensions([], {
		cwd,
		codingAgentEntry,
		modelRuntime,
		inlineExtensions: [
			(pi) => {
				pi.registerCommand("discarded", { handler: noop });
				pi.registerVirtualModel({
					provider: physical.provider,
					id: physical.id,
					name: "Invalid",
					route: () => ({ model: physical, thinkingLevel: "off" }),
				});
			},
			(pi) => pi.registerCommand("survives", { handler: noop }),
		],
	});
	expect(loaded.errors).toMatchObject([{ path: "<inline:1>", error: expect.stringContaining("conflicts") }]);
	expect(loaded.extensions.map(({ commands }) => [...commands.keys()])).toEqual([["survives"]]);
});

it("replaces an owner's tool set in one refresh and restores the next owner of a withdrawn name", async () => {
	const replace = Promise.withResolvers<(tools: readonly ReturnType<typeof tool>[]) => void>();
	const loaded = await inline(
		(pi) => {
			if (!("replaceRegisteredTools" in pi) || typeof pi.replaceRegisteredTools !== "function") {
				throw new Error("Missing hosted tool registration");
			}
			const replaceTools = pi.replaceRegisteredTools;
			replace.resolve((tools) => replaceTools(tools));
			pi.registerTool(tool("shared", "first owner"));
			pi.registerTool(tool("obsolete"));
		},
		(pi) => pi.registerTool(tool("shared", "second owner")),
	);
	expect(loaded.errors).toEqual([]);
	const refreshTools = vi.fn();
	const runner = await bindHost(loaded, cwd, { refreshTools });
	const replaceTools = await replace.promise;
	expect(runner.getToolDefinition("shared")?.label).toBe("first owner");
	replaceTools([tool("replacement"), tool("another")]);
	expect(runner.getToolDefinition("shared")?.label).toBe("second owner");
	expect(runner.getToolDefinition("obsolete")).toBeUndefined();
	expect(runner.getAllRegisteredTools().map(({ definition }) => definition.name)).toEqual([
		"replacement",
		"another",
		"shared",
	]);
	await flush();
	expect(refreshTools).toHaveBeenCalledOnce();
});

it("recognizes a protected or taken shortcut in every spelling", async () => {
	const register = (pi: ExtensionAPI, ...keys: Parameters<ExtensionAPI["registerShortcut"]>[0][]) => {
		for (const key of keys) pi.registerShortcut(key, { description: key, handler: noop });
	};
	const loaded = await inline(
		(pi) => register(pi, "esc", "return", "shift+ctrl+p", "alt+shift+x", "ctrl+y"),
		(pi) => register(pi, "shift+alt+x"),
	);
	const runner = await bindHost(loaded, cwd, {});
	const shortcuts = runner.getShortcuts({
		"app.interrupt": "escape",
		"tui.input.submit": "enter",
		"app.model.cycleBackward": ["ctrl+shift+p"],
		"tui.editor.yank": "ctrl+y",
	});
	expect([...shortcuts.keys()]).toEqual(["alt+shift+x", "ctrl+y"]);
	const messages = runner.getShortcutDiagnostics().map(({ message }) => message);
	expect(messages).toHaveLength(5);
	expect(messages[0]).toContain("app.interrupt");
	expect(messages[1]).toContain("tui.input.submit");
	expect(messages[2]).toContain("app.model.cycleBackward");
	expect(messages[3]).toContain("overrides tui.editor.yank");
	expect(messages[4]).toContain("<inline:1>");
});
