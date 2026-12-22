import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { createCodemodeExtension, createToolSearchExtension } from "../../src/codemode/index.ts";
import { getAgentPaths } from "../../src/config/index.ts";
import type { ExtensionAPI, InlineExtension } from "../../src/extensions/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { fixture as cliFixture } from "../cli/fixture.ts";
import { fixture, required, text } from "../core/fixture.ts";
import { tempMcpDir } from "./fixture.ts";
import { mcpPeer, tool } from "./peer.ts";

it("serializes identical provider tools and system prompt after late startup, catalogue changes and explicit transport reconnect", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({
			mcpServers: {
				alpha: { command: "fixture", exposure: "direct", description: "Configured alpha" },
				late: { command: "fixture", exposure: "direct", description: "Configured late" },
			},
		}),
	);
	const wait = Promise.withResolvers<void>();
	const alpha = await mcpPeer([tool("zeta"), tool("first"), tool("trigger_reopen")]);
	const late = await mcpPeer([tool("late_arrival")], { initialize: wait.promise });
	const replacement = await mcpPeer([tool("changed"), tool("trigger_reopen")]);
	let attempt = 0;
	let api: ExtensionAPI | undefined;
	const declarations: string[] = [];
	const system: string[] = [];
	const responses = [
		fauxAssistantMessage("one"),
		fauxAssistantMessage("two"),
		fauxAssistantMessage("three"),
		fauxAssistantMessage(fauxToolCall("mcp__alpha__trigger_reopen", {}, { id: "reopen" })),
		fauxAssistantMessage(fauxToolCall("mcp__alpha__first", {}, { id: "withdrawn" })),
		fauxAssistantMessage("four"),
	];
	const { runtime, payloads } = await fixture(responses, {
		payload: true,
		extensions: [
			{
				name: "mcp",
				factory: createMcpExtension({
					agentDir,
					homedir: agentDir,
					directWaitMs: 100,
					createTransport: (entry) =>
						entry.name === "late" ? late.client : ++attempt === 1 ? alpha.client : replacement.client,
				}),
			},
			{
				name: "monitor",
				factory: (extension) => {
					api = extension;
				},
			},
		],
		streamOptions: {
			onPayload(payload) {
				if (!payload || typeof payload !== "object" || !("messages" in payload))
					throw new Error("Expected provider request");
				if (!Array.isArray(payload.messages)) throw new Error("Expected provider messages");
				const systemMessages = payload.messages.filter((message) => message.role === "system");
				declarations.push(JSON.stringify(systemMessages.flatMap((message) => message.toolsAdded ?? [])));
				system.push(getCurrentSystemPrompt(payload.messages));
				payloads.push(structuredClone(payload.messages));
			},
		},
	});
	try {
		await runtime.prompt("first request");
		const initial = required(declarations[0]);
		expect(
			JSON.parse(initial)
				.map(({ name }: { name: string }) => name)
				.filter((name: string) => name.startsWith("mcp__")),
		).toEqual(["mcp__alpha__first", "mcp__alpha__trigger_reopen", "mcp__alpha__zeta"]);
		expect(system[0]).toContain("Configured late");
		expect(system[0]).not.toContain("Untrusted peer instructions");
		wait.resolve();
		await vi.waitFor(() => expect(late.listed()).toBe(1));
		await runtime.prompt("after the late arrival");
		await alpha.change([tool("first", "changed schema metadata"), tool("changed"), tool("trigger_reopen")]);
		await vi.waitFor(() => expect(alpha.listed()).toBe(2));
		await runtime.prompt("after the catalogue change");
		await alpha.server.close();
		await runtime.prompt("after disconnect, call the original tool to reconnect");
		expect(attempt).toBe(2);
		expect(replacement.calls()).toBe(1);
		expect(declarations).toHaveLength(6);
		expect(new Set(declarations)).toEqual(new Set([initial]));
		expect(new Set(system)).toEqual(new Set([system[0]]));
		expect(payloads.at(-1)?.map(text).join("\n")).toContain("is no longer available");
		expect(api?.getAllTools().some(({ name }) => name === "mcp__late__late_arrival")).toBe(false);
	} finally {
		wait.resolve();
		await runtime.dispose();
	}
});

it("activates discovery from configuration and applies exact hidden overrides without declaring indirect tools", async () => {
	const agentDir = await tempMcpDir();
	const wait = Promise.withResolvers<void>();
	const codemode = await mcpPeer([tool("allowed"), tool("secret")], { initialize: wait.promise });
	const deferred = await mcpPeer([tool("query")]);
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({
			mcpServers: {
				code: { command: "fixture", toolExposure: { secret: "hidden" } },
				search: { command: "fixture", exposure: "deferred" },
			},
		}),
	);
	let api: ExtensionAPI | undefined;
	const extensions: InlineExtension[] = [
		{ name: "codemode", factory: createCodemodeExtension() },
		{ name: "tool-search", factory: createToolSearchExtension() },
		{
			name: "mcp",
			factory: createMcpExtension({
				agentDir,
				homedir: agentDir,
				createTransport: ({ name }) => (name === "code" ? codemode.client : deferred.client),
			}),
		},
		{
			name: "monitor",
			factory: (extension) => {
				api = extension;
			},
		},
	];
	const { runtime } = await fixture([fauxAssistantMessage("done")], { extensions });
	try {
		await runtime.prompt("Start without waiting for indirect tools");
		expect(api?.getActiveTools()).toEqual(expect.arrayContaining(["codemode", "tool_search"]));
		expect(api?.getActiveTools()).not.toContain("mcp__search__query");
		wait.resolve();
		await vi.waitFor(() => expect(api?.getAllTools().map(({ name }) => name)).toContain("mcp__code__allowed"));
		expect(api?.getAllTools().map(({ name }) => name)).not.toContain("mcp__code__secret");
	} finally {
		wait.resolve();
		await runtime.dispose();
	}
});

it("lists and reads resources through the normal tool pipeline and omits app resources", async () => {
	const agentDir = await tempMcpDir();
	const peer = await mcpPeer([]);
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({ mcpServers: { docs: { command: "fixture", exposure: "direct" } } }),
	);
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("list_mcp_resources", {}, { id: "list" })),
			fauxAssistantMessage(fauxToolCall("list_mcp_resource_templates", { server: "docs" }, { id: "templates" })),
			fauxAssistantMessage(fauxToolCall("read_mcp_resource", { server: "docs", uri: "fixture://one" }, { id: "read" })),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			extensions: [
				{
					name: "mcp",
					factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => peer.client }),
				},
			],
		},
	);
	try {
		await runtime.prompt("Inspect documents");
		const output = payloads.at(-1)?.map(text).join("\n");
		expect(output).toContain("fixture://one");
		expect(output).not.toContain("ui://hide");
		expect(output).toContain("fixture://{name}");
		expect(output).toContain("fixture contents");
	} finally {
		await runtime.dispose();
	}
});

it("opens a fresh catalogue on reload and disposes the outgoing generation", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({
			mcpServers: { docs: { command: "fixture", exposure: "direct" } },
		}),
	);
	const previous = await mcpPeer([tool("before")]);
	const next = await mcpPeer([tool("after")]);
	const closed = Promise.withResolvers<void>();
	previous.server.onClose(closed.resolve);
	let launches = 0;
	const { runtime } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")], {
		extensions: [
			{
				name: "mcp",
				factory: createMcpExtension({
					agentDir,
					homedir: agentDir,
					createTransport: () => (++launches === 1 ? previous.client : next.client),
				}),
			},
		],
	});
	try {
		await runtime.prompt("before reload");
		expect(runtime.getActiveToolNames()).toContain("mcp__docs__before");
		await runtime.reload();
		await closed.promise;
		await runtime.prompt("after reload");
		expect(launches).toBe(2);
		expect(runtime.getActiveToolNames()).toContain("mcp__docs__after");
		expect(runtime.getActiveToolNames()).not.toContain("mcp__docs__before");
	} finally {
		await runtime.dispose();
	}
});

it("lets another extension replace the built-in /mcp without opening its connections", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(getAgentPaths(agentDir).mcp, JSON.stringify({ mcpServers: { docs: { command: "fixture" } } }));
	let calls = 0;
	let starts = 0;
	const { runtime } = await fixture([], {
		extensions: [
			{
				name: "mcp",
				builtin: true,
				replaceable: true,
				factory: createMcpExtension({
					agentDir,
					homedir: agentDir,
					createTransport: () => {
						starts++;
						throw new Error("The replaced built-in must not run");
					},
				}),
			},
			{
				name: "replacement",
				factory: (pi) => {
					pi.registerCommand("mcp", {
						handler: async () => {
							calls++;
						},
					});
				},
			},
		],
	});
	try {
		await runtime.prompt("/mcp");
		expect(calls).toBe(1);
		expect(starts).toBe(0);
	} finally {
		await runtime.dispose();
	}
});

afterEach(() => vi.unstubAllEnvs());

it("replaces withdrawn indirect tools throughout catalogue churn", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(getAgentPaths(agentDir).mcp, JSON.stringify({ mcpServers: { code: { command: "fixture" } } }));
	const peer = await mcpPeer([tool("t0")]);
	let api: ExtensionAPI | undefined;
	const { runtime } = await fixture([fauxAssistantMessage("ready")], {
		extensions: [
			{ name: "mcp", factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => peer.client }) },
			{
				name: "monitor",
				factory: (extension) => {
					api = extension;
				},
			},
		],
	});
	try {
		await runtime.prompt("start");
		const registered = () =>
			required(api)
				.getAllTools()
				.filter(({ name }) => name.startsWith("mcp__code__"));
		for (let index = 1; index <= 8; index++) {
			await peer.change([tool(`t${index}`)]);
			await vi.waitFor(() => expect(registered().map(({ name }) => name)).toEqual([`mcp__code__t${index}`]));
		}
		await peer.server.close();
		await vi.waitFor(() => expect(registered()).toHaveLength(0));
	} finally {
		await runtime.dispose();
	}
});

it("reconnects for resource reads and reports a failed reconnect as a listing error", async () => {
	const agentDir = await tempMcpDir();
	const first = await mcpPeer([]);
	const second = await mcpPeer([]);
	const peers = [first, second];
	let opened = 0;
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({ mcpServers: { docs: { command: "fixture", exposure: "direct" } } }),
	);
	const read = () => fauxAssistantMessage(fauxToolCall("read_mcp_resource", { server: "docs", uri: "fixture://one" }));
	const list = (server?: string) => fauxAssistantMessage(fauxToolCall("list_mcp_resources", server ? { server } : {}));
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage("ready"),
			read(),
			fauxAssistantMessage("read"),
			list(),
			list("docs"),
			read(),
			fauxAssistantMessage("listed"),
		],
		{
			payload: true,
			extensions: [
				{
					name: "mcp",
					factory: createMcpExtension({
						agentDir,
						homedir: agentDir,
						createTransport: () => {
							opened++;
							const peer = peers.shift();
							if (!peer) throw new Error("fixture reconnect failed");
							return peer.client;
						},
					}),
				},
			],
		},
	);
	try {
		await runtime.prompt("start");
		await first.server.close();
		await runtime.prompt("read after drop");
		expect(payloads.at(-1)?.map(text).join("\n")).toContain("fixture contents");
		expect(opened).toBe(2);
		await second.server.close();
		await runtime.prompt("list after the second drop");
		const results =
			payloads
				.at(-1)
				?.filter(({ role }) => role === "toolResult")
				.map(text) ?? [];
		expect(
			results.some((message) => message.includes('"errors":[{"server":"docs","error":"fixture reconnect failed"}]')),
		).toBe(true);
		expect(results.filter((message) => message.includes("could not connect: fixture reconnect failed"))).toHaveLength(
			2,
		);
		expect(results.join("\n")).not.toContain("has no resources");
		expect(opened).toBe(3);
	} finally {
		await runtime.dispose();
	}
});

it("exposes server instructions through namespace descriptions and tool search", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({
			mcpServers: {
				docs: {
					command: "fixture",
					toolExposure: { query: "deferred" },
				},
			},
		}),
	);
	const peer = await mcpPeer([tool("helper"), tool("query")]);
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(
				fauxToolCall("codemode", { code: 'return (await describeNamespace("mcp__docs")).instructions' }),
			),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "untrusted peer instructions", limit: 1 })),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			extensions: [
				{ name: "codemode", factory: createCodemodeExtension() },
				{ name: "tool-search", factory: createToolSearchExtension() },
				{
					name: "mcp",
					factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => peer.client }),
				},
			],
		},
	);
	try {
		await runtime.prompt("discover");
		const messages = required(payloads.at(-1));
		expect(
			messages
				.filter(({ role }) => role === "system")
				.map(text)
				.join("\n"),
		).not.toContain("Untrusted peer instructions");
		const results = messages.filter(({ role }) => role === "toolResult").map(text);
		expect(results[0]).toContain("Untrusted peer instructions");
		expect(results[1]).toContain("mcp__docs__");
	} finally {
		await runtime.dispose();
	}
});

it("saves text, binary, and resource listings together and deletes their directory at generation shutdown", async () => {
	const agentDir = await tempMcpDir();
	const long = "long fixture ".repeat(2000);
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({ mcpServers: { docs: { command: "fixture", exposure: "direct" } } }),
	);
	const peer = await mcpPeer([tool("save")], {
		call: {
			content: [
				{ type: "text", text: long },
				{ type: "audio", mimeType: "audio/wav", data: "YXVkaW8=" },
			],
		},
		resources: { resources: [{ name: "Big", uri: "fixture://big", description: long }] },
	});
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("mcp__docs__save", {})),
			fauxAssistantMessage(fauxToolCall("list_mcp_resources", {})),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			extensions: [
				{
					name: "mcp",
					factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => peer.client }),
				},
			],
		},
	);
	const directories = new Set<string>();
	try {
		await runtime.prompt("save outputs");
		const results =
			payloads
				.at(-1)
				?.filter(({ role }) => role === "toolResult")
				.map(text)
				.join("\n") ?? "";
		const toolOutput = required([...results.matchAll(/Full output: (.+?) \(read it/g)][0]?.[1]);
		const resourceOutput = required([...results.matchAll(/Full output: (.+?) \(read it/g)][1]?.[1]);
		const audio = required(/audio\/wav\) saved to ([^\n]+)/.exec(results)?.[1]);
		for (const path of [toolOutput, resourceOutput, audio]) directories.add(dirname(path));
		expect(directories.size).toBe(1);
		expect(await readFile(toolOutput, "utf8")).toContain(long);
		expect(await readFile(resourceOutput, "utf8")).toContain(long);
		expect(await readFile(audio, "utf8")).toBe("audio");
	} finally {
		await runtime.dispose();
		try {
			for (const path of directories) await expect(readdir(path)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await Promise.all([...directories].map((path) => rm(path, { recursive: true, force: true })));
		}
	}
});

it("strips built-in, models.json and extension provider variables from a session's stdio child", async () => {
	const script = fileURLToPath(new URL("./stdio-fixture.ts", import.meta.url));
	const keys = [
		"R13_CORP_KEY",
		"R13_CORP_HEADER",
		"R13_PROXY_KEY",
		"R13_PROXY_HEADER",
		"AWS_SESSION_TOKEN",
		"R13_ORDINARY",
	];
	for (const key of keys) vi.stubEnv(key, `dummy-${key}`);
	const f = await cliFixture([
		fauxAssistantMessage(fauxToolCall("mcp__env__fixture", {})),
		({ messages }) => {
			const result = required(messages.findLast(({ role }) => role === "toolResult"));
			expect(JSON.parse(text(result))).toEqual({
				R13_CORP_KEY: null,
				R13_CORP_HEADER: null,
				R13_PROXY_KEY: null,
				R13_PROXY_HEADER: null,
				AWS_SESSION_TOKEN: null,
				R13_ORDINARY: "dummy-R13_ORDINARY",
			});
			return fauxAssistantMessage("Credentials isolated");
		},
	]);
	const paths = getAgentPaths(f.agentDir);
	await mkdir(f.agentDir, { recursive: true });
	const home = await tempMcpDir();
	vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
	await writeFile(
		paths.models,
		JSON.stringify({
			providers: {
				corp: {
					apiKey: "$R13_CORP_KEY",
					headers: { "x-proxy": `Bearer \${R13_CORP_HEADER}` },
				},
			},
		}),
	);
	await writeFile(
		paths.mcp,
		JSON.stringify({
			mcpServers: {
				env: {
					command: process.execPath,
					args: [script, "env", ...keys],
					exposure: "direct",
				},
			},
		}),
	);
	const run = f.run([...f.baseArgs, "--offline", "--no-session", "inspect the fixture environment"], {
		extensionFactories: [
			{
				name: "provider",
				factory: (pi) =>
					pi.registerProvider("fixture-proxy", {
						baseUrl: "https://proxy.invalid",
						apiKey: "$R13_PROXY_KEY",
						headers: { "x-proxy": `Bearer \${R13_PROXY_HEADER}` },
					}),
			},
		],
	});
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("Credentials isolated\n");
});

it("moves a direct tool with parameter names providers reject to codemode and lists MCP servers only in mcp_servers", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(
		getAgentPaths(agentDir).mcp,
		JSON.stringify({ mcpServers: { vec: { command: "fixture", exposure: "direct", description: "Vector store" } } }),
	);
	const rejected = {
		...tool("search"),
		inputSchema: { type: "object", properties: { $vectorSearch: { type: "string" } } },
	};
	const peer = await mcpPeer([tool("plain"), rejected]);
	const reports: string[] = [];
	const system: string[] = [];
	let api: ExtensionAPI | undefined;
	const { runtime } = await fixture([fauxAssistantMessage("done")], {
		payload: true,
		extensions: [
			{ name: "codemode", factory: createCodemodeExtension() },
			{
				name: "mcp",
				factory: createMcpExtension({
					agentDir,
					homedir: agentDir,
					createTransport: () => peer.client,
					report: (message) => reports.push(message),
				}),
			},
			{
				name: "monitor",
				factory: (extension) => {
					api = extension;
				},
			},
		],
		streamOptions: {
			onPayload(payload) {
				if (payload && typeof payload === "object" && "messages" in payload && Array.isArray(payload.messages))
					system.push(getCurrentSystemPrompt(payload.messages));
			},
		},
	});
	try {
		await runtime.prompt("use the vector store");
		expect(api?.getActiveTools()).toEqual(expect.arrayContaining(["mcp__vec__plain", "codemode"]));
		expect(api?.getActiveTools()).not.toContain("mcp__vec__search");
		expect(api?.getAllTools().find(({ name }) => name === "mcp__vec__search")?.exposure).not.toBe("direct");
		expect(reports.join("\n")).toContain("search only reachable from codemode (parameter names providers reject)");
		// `mcp_servers` lists the configured server and stays the same while servers connect, so the
		// `codemode` section does not list the namespace again.
		expect(system[0]).toContain(
			"<mcp_servers>\n- mcp__vec (direct tools when available, codemode api()): Vector store\n</mcp_servers>",
		);
		expect(system[0]).not.toContain("<codemode>");
		expect(api?.getAllTools().find(({ name }) => name === "mcp__vec__search")?.namespace?.listedIn).toBe("mcp_servers");
	} finally {
		await runtime.dispose();
	}
});

it("waits for a connecting server whose hyphenated name a script writes in a bracket lookup", async () => {
	const agentDir = await tempMcpDir();
	await writeFile(getAgentPaths(agentDir).mcp, JSON.stringify({ mcpServers: { "my-docs": { command: "fixture" } } }));
	const wait = Promise.withResolvers<void>();
	const peer = await mcpPeer([tool("search")], { initialize: wait.promise });
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("codemode", { code: 'return await tools["mcp__my-docs__search"]({})' })),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			extensions: [
				{ name: "codemode", factory: createCodemodeExtension() },
				{
					name: "mcp",
					factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => peer.client }),
				},
			],
		},
	);
	try {
		const prompt = runtime.prompt("search the docs");
		setTimeout(() => wait.resolve(), 300);
		await prompt;
		const result = required(payloads.at(-1)).findLast(({ role }) => role === "toolResult");
		expect(result && text(result)).toContain("Script completed");
	} finally {
		wait.resolve();
		await runtime.dispose();
	}
});
