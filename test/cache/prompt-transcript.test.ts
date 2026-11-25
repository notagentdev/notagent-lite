import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createToolSearchExtension } from "../../src/codemode/tool-search/index.ts";
import { createNoopUI, type ExtensionAPI, type InlineExtension } from "../../src/extensions/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { mcpPeer, tool } from "../mcp/peer.ts";
import { start } from "../modes/interactive/harness.ts";
import { turnOf } from "./agent.ts";
import { formatRow, tokensThrough, totals } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

const addedTool = "cache_fixture_lookup";
const fixtureText = "Stable cache fixture input. ".repeat(350);
const responseText = "Findings from a completed step. ".repeat(650);
const patchText = "New cache fixture section";
const mcpDescription = "Cache fixture peer to disable";

const scenarios = [
	"P1 extension",
	"P1 tool search",
	"P2 extension",
	"P2 MCP",
	"P3 resume",
	"P3 resume with tool",
	"P4 fold",
] as const;

it.each(scenarios)(
	"measures the Anthropic cache for %s",
	async (scenario) => {
		let api: ExtensionAPI | undefined;
		let revision = false;
		const peer = scenario === "P2 MCP" ? await mcpPeer([tool("fixture")]) : undefined;
		const extensions: InlineExtension[] = [
			{
				name: "fixture",
				factory: (pi) => {
					api = pi;
					if (peer)
						pi.registerMcpServer("cache_fixture", {
							command: "in-memory",
							exposure: "deferred",
							description: mcpDescription,
						});
					pi.registerTool({
						name: addedTool,
						label: addedTool,
						description: "Look up a cache fixture value",
						exposure: scenario === "P1 tool search" ? "deferred" : "model-only",
						defaultActive: scenario === "P3 resume with tool" && revision,
						parameters: Type.Object({}),
						async execute() {
							return { content: [{ type: "text", text: "Fixture value" }], details: undefined };
						},
					});
					pi.on("before_agent_start", (event) => {
						if (revision && (scenario === "P2 extension" || scenario === "P4 fold"))
							event.systemPromptOptions.sections.fixture = patchText;
					});
				},
			},
		];
		if (scenario === "P1 tool search" || peer)
			extensions.push({ name: "search", factory: createToolSearchExtension() });
		if (peer)
			extensions.push({
				name: "mcp",
				factory: createMcpExtension({ createTransport: () => peer.client, managerView: async () => "Disable" }),
			});
		const fixture = await simulatedSession({
			files: {},
			extensions,
			transcriptChanges: true,
			ui: peer ? createNoopUI() : undefined,
			persist: scenario.startsWith("P3"),
			folding: scenario === "P4 fold",
			activeTools: [
				"read",
				...(scenario === "P1 tool search" || peer ? ["tool_search"] : []),
				...(scenario === "P4 fold" ? ["context_fold"] : []),
			],
			appendSystemPrompt: [fixtureText],
			script: ({ index }) => {
				if (scenario === "P1 tool search" && index === 6)
					return { toolCalls: [{ name: "tool_search", input: { query: addedTool } }] };
				if (scenario === "P4 fold" && index === 7)
					return {
						toolCalls: [{ name: "context_fold", input: { action: "fold", summary: "Fixture work complete." } }],
					};
				return { text: responseText };
			},
		});
		try {
			let { runtime } = fixture;
			const { session, simulator, model } = fixture;
			expect(model.compat).toMatchObject({ supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true });
			for (let turn = 0; turn < 6; turn++) await runtime.prompt(`Fixture turn ${turn}`);
			revision = true;
			if (scenario === "P1 extension") api?.setActiveTools(["read", addedTool]);
			if (peer) await runtime.prompt("/mcp cache_fixture");
			if (scenario.startsWith("P3")) {
				const file = session.getSessionFile();
				if (!file) throw new Error("Fixture journal must be on disk");
				await runtime.dispose();
				runtime = await fixture.createRuntime(await SessionManager.open(file));
				if (scenario === "P3 resume with tool") api?.setActiveTools(["read", addedTool]);
			}
			await runtime.prompt("First changed turn");
			await runtime.prompt("Second changed turn");
			if (scenario === "P4 fold") {
				revision = false;
				await runtime.prompt("Third changed turn");
			}
			expect(simulator.errors).toEqual([]);
			expect(simulator.requests).toHaveLength(scenario === "P4 fold" ? 10 : scenario === "P1 tool search" ? 9 : 8);
			const serialized = JSON.stringify(simulator.requests.map(({ body }) => body));
			if (scenario === "P1 extension" || scenario === "P1 tool search" || scenario === "P3 resume with tool")
				expect(serialized).toContain(addedTool);
			if (scenario === "P2 extension" || scenario === "P4 fold") expect(serialized).toContain(patchText);
			if (peer) expect(JSON.stringify(simulator.requests[0]?.body).includes(mcpDescription)).toBe(true);
			if (scenario === "P4 fold") expect(serialized).toContain("[Folded context");
			const assertPatch = (index: number, marker: string) => {
				const previous = simulator.requests[index - 1];
				const request = simulator.requests[index];
				if (!request || !previous) throw new Error("Missing requests around the patch");
				const patch = request.blocks.findIndex(
					({ messageIndex, block }) => messageIndex >= 0 && JSON.stringify(block).includes(marker),
				);
				expect(patch, `missing serialized patch for ${marker}`).toBeGreaterThan(0);
				const cached = Math.min(previous.blocks.length - 1, patch - 1);
				expect(request.usage.cache_read_input_tokens).toBeGreaterThanOrEqual(tokensThrough(request, cached));
			};
			switch (scenario) {
				case "P1 extension":
				case "P3 resume with tool":
					assertPatch(6, addedTool);
					break;
				case "P1 tool search":
					assertPatch(7, "tool_addition");
					break;
				case "P2 extension":
					assertPatch(6, patchText);
					break;
				case "P2 MCP":
					assertPatch(6, "Removed system prompt section");
					expect(serialized).toContain("mcp_servers");
					break;
				case "P3 resume": {
					const previous = simulator.requests[5];
					const resumed = simulator.requests[6];
					if (!resumed || !previous) throw new Error("Missing requests around resume");
					expect(resumed.usage.cache_read_input_tokens).toBe(tokensThrough(previous, previous.blocks.length - 1));
					expect(resumed.body.system).toEqual(previous.body.system);
					expect(resumed.body.tools).toEqual(previous.body.tools);
					break;
				}
				case "P4 fold": {
					assertPatch(6, patchText);
					const folded = simulator.requests[8];
					if (!folded) throw new Error("Missing request after fold");
					expect(folded.blocks.some(({ block }) => String(block.text).includes(patchText))).toBe(true);
					const foldStart = folded.blocks.findIndex(({ block }) => block.text === "Fixture turn 0");
					expect(foldStart).toBeGreaterThan(0);
					expect(folded.usage.cache_read_input_tokens).toBe(tokensThrough(folded, foldStart));
					assertPatch(9, "Removed system prompt section");
					break;
				}
			}
			console.log(formatRow(scenario, totals(simulator.requests)));
		} finally {
			await peer?.server.close();
		}
	},
	20_000,
);

it("keeps the serialized session requests and their cache numbers identical with automatic titles enabled", async () => {
	const run = async (enabled: boolean, cwd?: string) => {
		const { runtime, simulator, session } = await simulatedSession({
			cwd,
			files: {},
			folding: false,
			activeTools: ["read"],
			appendSystemPrompt: [fixtureText],
			script: (request) =>
				turnOf(request).prompt?.startsWith("Generate a concise, single-line task title")
					? { text: "Investigate cache reuse" }
					: { text: responseText },
		});
		const stop = new AbortController();
		const ui = await start(runtime, { signal: stop.signal, testSessionNaming: enabled });
		try {
			ui.terminal.enter("Analyze cache reuse");
			await vi.waitFor(() => {
				expect(runtime.isIdle).toBe(true);
				expect(runtime.getSessionStats().assistantMessages).toBe(1);
				expect(runtime.sessionName).toBe(enabled ? "Investigate cache reuse" : undefined);
			});
			ui.terminal.enter("Continue the investigation");
			await vi.waitFor(() => {
				expect(runtime.isIdle).toBe(true);
				expect(runtime.getSessionStats().assistantMessages).toBe(2);
			});
			const titles = simulator.requests.filter((request) =>
				turnOf(request).prompt?.startsWith("Generate a concise, single-line task title"),
			);
			expect(titles).toHaveLength(enabled ? 1 : 0);
			for (const title of titles) {
				expect(title.body).not.toHaveProperty("system");
				expect(title.body).not.toHaveProperty("tools");
				expect(title.usage.cache_creation_input_tokens).toBe(0);
				expect(title.usage.cache_read_input_tokens).toBe(0);
			}
			const requests = simulator.requests.filter((request) => !titles.includes(request));
			expect(requests).toHaveLength(2);
			expect(simulator.errors).toEqual([]);
			expect(totals(requests).read).toBeGreaterThan(0);
			return {
				cwd: session.getCwd(),
				bytes: requests.map(({ rawBody }) => rawBody),
				cache: totals(requests),
				usage: runtime.getSessionStats().tokens,
			};
		} finally {
			stop.abort();
			await ui.closed;
		}
	};
	const baseline = await run(false);
	expect(await run(true, baseline.cwd)).toEqual(baseline);
});
