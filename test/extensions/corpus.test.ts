import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Box } from "@notagent-lite/tui";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createExtensionDiscovery,
	createNoopUI,
	type HostedLoadResult,
	loadExtensions,
	wrapRegisteredTool,
} from "../../src/extensions/index.ts";
import { bindHost, codingAgentEntry, theme } from "./host-fixture.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

async function materialize(source: string, destination: string) {
	await mkdir(destination, { recursive: true });
	for (const entry of await readdir(source, { withFileTypes: true })) {
		if (entry.isDirectory()) await materialize(join(source, entry.name), join(destination, entry.name));
		else if (entry.name.endsWith(".fixture")) {
			await writeFile(
				join(destination, entry.name.slice(0, -".fixture".length)),
				await readFile(join(source, entry.name)),
			);
		}
	}
}

type Registrations = {
	tools?: string[];
	commands?: string[];
	flags?: string[];
	shortcuts?: string[];
	events?: string[];
	messageRenderers?: string[];
	entryRenderers?: string[];
};

const expected: Record<string, Registrations> = {
	"bash-spawn-hook.ts": { tools: ["bash"] },
	"bookmark.ts": { commands: ["bookmark", "unbookmark"] },
	"built-in-tool-renderer.ts": { tools: ["read", "bash", "edit", "write"] },
	"claude-rules.ts": { events: ["session_start", "before_agent_start"] },
	"commands.ts": { commands: ["commands"] },
	"confirm-destructive.ts": { events: ["session_before_switch", "session_before_fork"] },
	"custom-provider-gitlab-duo/index.ts": {},
	"debug-provider.ts": {
		commands: ["debug-provider"],
		events: ["turn_start", "provider_stream_event", "message_end", "turn_end"],
		entryRenderers: ["debug-provider-events"],
	},
	"dynamic-resources/index.ts": { events: ["resources_discover"] },
	"entry-renderer.ts": { commands: ["status-card"], entryRenderers: ["status-card"] },
	"event-bus.ts": { commands: ["emit"], events: ["session_start"] },
	"hello.ts": { tools: ["hello"] },
	"input-transform.ts": { events: ["input"] },
	"input-transform-streaming.ts": { events: ["input"] },
	"message-renderer.ts": { commands: ["status"], messageRenderers: ["status-update"] },
	"permission-gate.ts": { events: ["tool_call"] },
	"pirate.ts": { commands: ["pirate"], events: ["before_agent_start"] },
	"plan-mode/index.ts": {
		commands: ["plan", "todos"],
		flags: ["plan"],
		shortcuts: ["ctrl+alt+p"],
		events: ["tool_call", "context", "before_agent_start", "turn_end", "agent_end", "session_start"],
	},
	"project-trust.ts": { events: ["project_trust", "session_start"] },
	"protected-paths.ts": { events: ["tool_call"] },
	"provider-payload.ts": { events: ["before_provider_request", "after_provider_response"] },
	"prompt-customizer.ts": { events: ["before_agent_start"] },
	"reload-runtime.ts": { commands: ["reload-runtime"], tools: ["reload_runtime"], events: ["agent_settled"] },
	"send-user-message.ts": { commands: ["ask", "steer", "followup", "askwith"] },
	"session-name.ts": { commands: ["session-name"] },
	"shutdown-command.ts": { commands: ["quit"], tools: ["finish_and_exit", "deploy_and_exit"] },
	"structured-output.ts": { tools: ["structured_output"] },
	"system-prompt-header.ts": { events: ["agent_start", "session_shutdown"] },
	"todo.ts": { tools: ["todo"], commands: ["todos"], events: ["session_start", "session_tree"] },
	"tools.ts": { commands: ["tools"], events: ["session_start", "session_tree"] },
	"truncated-tool.ts": { tools: ["rg"] },
};

describe("upstream compatibility corpus", () => {
	let cwd: string;
	let corpus: string;
	let loaded: HostedLoadResult;

	beforeAll(async () => {
		cwd = await mkdtemp(join(tmpdir(), "nal-extensions-"));
		corpus = join(cwd, "examples");
		await materialize(join(fixtures, "pi-examples"), corpus);
		const discovery = createExtensionDiscovery({ cwd, agentDir: cwd, cliPaths: [corpus], noExtensions: true });
		const result = await discovery.discover(false);
		expect(result.errors).toEqual([]);
		loaded = await loadExtensions(result.entries, { cwd, codingAgentEntry });
	});

	afterAll(async () => {
		loaded?.runtime.invalidate();
		if (cwd) await rm(cwd, { recursive: true, force: true });
	});

	it("loads every copied extension entrypoint through discovery and the real loader", () => {
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions.map(({ path }) => relative(corpus, path).split(sep).join("/")).sort()).toEqual(
			Object.keys(expected).sort(),
		);
	});

	it.each(Object.entries(expected))("loads the registrations declared by %s", (name, registrations) => {
		const extension = loaded.extensions.find(({ path }) => path === join(corpus, name));
		expect(extension, JSON.stringify(loaded.errors)).toBeDefined();
		expect({
			tools: [...(extension?.tools.keys() ?? [])],
			commands: [...(extension?.commands.keys() ?? [])],
			flags: [...(extension?.flags.keys() ?? [])],
			shortcuts: [...(extension?.shortcuts.keys() ?? [])],
			events: [...(extension?.handlers.keys() ?? [])],
			messageRenderers: [...(extension?.messageRenderers.keys() ?? [])],
			entryRenderers: [...(extension?.entryRenderers?.keys() ?? [])],
		}).toEqual({
			tools: [],
			commands: [],
			flags: [],
			shortcuts: [],
			events: [],
			messageRenderers: [],
			entryRenderers: [],
			...registrations,
		});
	});

	it("runs a shell gate, command, tool, renderer, provider and resource handler through the host", async () => {
		const notify = vi.fn();
		const setSessionName = vi.fn();
		const runner = await bindHost(loaded, cwd, { setSessionName });
		expect(
			await runner.emitToolCall({
				type: "tool_call",
				toolCallId: "gate",
				toolName: "bash",
				input: { command: "sudo echo demo" },
			}),
		).toEqual({
			block: true,
			reason: "Dangerous command blocked (no UI for confirmation)",
		});
		const ui = createNoopUI(() => theme);
		ui.notify = notify;
		runner.setUIContext(ui, "tui");
		await runner.getCommand("session-name")?.handler("example", runner.createCommandContext());
		expect(setSessionName).toHaveBeenCalledWith("example");
		expect(notify).toHaveBeenCalledWith("Session named: example", "info");
		const hello = runner.getAllRegisteredTools().find((tool) => tool.definition.name === "hello");
		expect(hello).toBeDefined();
		if (!hello) throw new Error("Missing hello tool");
		expect(await wrapRegisteredTool(hello, runner).execute("greet", { name: "Ada" })).toEqual({
			content: [{ type: "text", text: "Hello, Ada!" }],
			details: { greeted: "Ada" },
		});
		const renderer = runner.getMessageRenderer("status-update");
		const rendered = renderer?.(
			{ role: "custom", customType: "status-update", display: true, content: "ready", timestamp: 0 },
			{ expanded: false, outputPad: 1, keyHint: () => "", keyText: () => "" },
			theme,
		);
		expect(rendered).toBeInstanceOf(Box);
		expect(rendered?.render(80).join("\n")).toContain("ready");
		expect(runner.getModelRegistry().getRegisteredProviderConfig("gitlab-duo")?.models?.length).toBeGreaterThan(1);
		const resources = await runner.emitResourcesDiscover(cwd, "startup");
		expect(resources.skillPaths).toEqual([
			{
				path: await realpath(join(corpus, "dynamic-resources", "SKILL.md")),
				extensionPath: join(corpus, "dynamic-resources", "index.ts"),
			},
		]);
	});
});

it("shares legacy and current modules, and creates schemas recognized by the host TypeBox", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "nal-legacy-"));
	try {
		const path = join(cwd, "legacy.ts");
		await writeFile(path, await readFile(join(fixtures, "legacy.ts.fixture")));
		const discovery = createExtensionDiscovery({ cwd, agentDir: dirname(cwd), cliPaths: [path], noExtensions: true });
		const loaded = await loadExtensions((await discovery.discover(false)).entries, { cwd, codingAgentEntry });
		expect(loaded.errors).toEqual([]);
		const runner = await bindHost(loaded, cwd);
		const tool = runner.getAllRegisteredTools()[0];
		if (!tool) throw new Error("Missing legacy tool");
		expect(Value.Check(tool.definition.parameters, { choice: "a" })).toBe(true);
		expect(Value.Check(tool.definition.parameters, { choice: "c" })).toBe(false);
		const { details } = await wrapRegisteredTool(tool, runner).execute("legacy", { choice: "a" });
		expect(details).toEqual({ Type, Compile, Value, shared: true });
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
