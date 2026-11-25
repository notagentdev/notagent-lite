import { writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createCodemodeExtension, createToolSearchExtension } from "../../src/codemode/index.ts";
import { getAgentPaths } from "../../src/config/index.ts";
import type { ExtensionAPI, InlineExtension } from "../../src/extensions/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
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
				system.push(JSON.stringify(systemMessages.map((message) => message.content)));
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
		expect(payloads.at(-1)?.map(text).join("\n")).toContain("mcp");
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
