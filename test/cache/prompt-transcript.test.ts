import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createToolSearchExtension } from "../../src/codemode/tool-search/index.ts";
import { createNoopUI, type ExtensionAPI, type InlineExtension } from "../../src/extensions/index.ts";
import * as folding from "../../src/fold/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { mcpPeer, tool } from "../mcp/peer.ts";
import { start } from "../modes/interactive/harness.ts";
import { turnOf } from "./agent.ts";
import type { BilledRequest } from "./anthropic-simulator.ts";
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

// The declaration journaled before file recovery was added.
const legacyFoldDescription = `Manage your own context: fold finished work into a summary, restore it, or search inside folds.

Long tasks fill the context with tool output you no longer need verbatim: a search whose result you have used, a test run you have read, a dead end. Folding replaces such a stretch with a summary you write, which keeps the context small and the session going much longer. The original stays in the session and can be restored.

Actions:
- status: shows context usage, the default range, the steps available to fold, and active folds.
- fold: with \`summary\` alone, folds from the oldest unfolded step through the newest finished step. Use an explicit \`from\` to extend the preceding fold, or an explicit \`to\` to leave recent steps out. User messages in the range are preserved.
- unfold: restores the steps behind \`fold_id\` when you need their exact content again.
- search: finds \`query\` inside active folds.

Guidelines:
- Fold when a context reminder asks. On your own, fold only after a long stretch of finished tool work. Supply a summary, omit from and to, and skip status. Never fold after every step. You can send the fold with your next tool calls in the same reply, saving a request.
- Write the summary for yourself later. Keep decisions and reasons, paths, exact identifiers, commands and outcomes, resolved errors, and open work. Leave out narration.
- Preserve any output you still need verbatim. The step making the fold call stays in context.`;

it.each([false, true])(
	"changes only the context_fold declaration when reopening with in-place tool support %s",
	async (transcriptChanges) => {
		const create = folding.createContextFoldToolDefinition;
		const legacy = vi.spyOn(folding, "createContextFoldToolDefinition").mockImplementation((host) => {
			const tool = create(host);
			const { parameters } = tool;
			return {
				...tool,
				description: legacyFoldDescription,
				parameters: {
					...parameters,
					properties: {
						...parameters.properties,
						action: { ...parameters.properties.action, enum: ["status", "fold", "unfold", "search"] },
						fold_id: { ...parameters.properties.fold_id, description: "unfold: id of the fold to restore." },
					},
				},
			};
		});
		const prompt = "Read the existing summary.";
		try {
			const { runtime, session, simulator, createRuntime } = await simulatedSession({
				files: {},
				persist: true,
				folding: true,
				transcriptChanges,
				activeTools: ["read", "context_fold"],
				appendSystemPrompt: [fixtureText],
				script: ({ index }) =>
					index === 1
						? { toolCalls: [{ name: "context_fold", input: { action: "fold", summary: "Fixture findings" } }] }
						: { text: responseText },
			});
			await runtime.prompt("Gather evidence.");
			await runtime.prompt("Fold the evidence.");
			const leaf = session.getLeafId();
			const journal = session.getSessionFile();
			if (!leaf || !journal) throw new Error("Missing saved session");
			await runtime.prompt(prompt);
			const before = simulator.requests.at(-1);
			await runtime.dispose();
			legacy.mockRestore();

			const resumedSession = await SessionManager.open(journal);
			resumedSession.branch(leaf);
			const resumed = await createRuntime(resumedSession);
			await resumed.prompt(prompt);
			const after = simulator.requests.at(-1);
			if (!before || !after) throw new Error("Missing requests around the tool update");
			expect(after).not.toBe(before);
			expect(simulator.errors).toEqual([]);
			const declaration = (request: BilledRequest) => {
				const block = request.blocks.find(({ source, block }) => source === "tool" && block.name === "context_fold");
				if (!block) throw new Error("Missing context_fold declaration");
				return block.block;
			};
			const original = declaration(before);
			expect(original.description).toBe(legacyFoldDescription);
			const updated = {
				name: "context_fold",
				description: expect.stringContaining("restore_to_file"),
				input_schema: {
					properties: {
						action: { enum: ["status", "fold", "read", "restore_to_file", "unfold", "search"] },
						entry_id: { description: "read: id of a folded result." },
						fold_id: { description: "restore_to_file or unfold: id of an active fold." },
					},
				},
			};
			if (transcriptChanges) {
				const additions = after.blocks.filter(({ block }) => block.type === "tool_addition");
				expect(additions).toHaveLength(1);
				expect(additions[0]).toBe(after.blocks.at(-1));
				expect(additions[0]?.block.tool).toMatchObject({ type: "tool_definition", definition: updated });
				const promptBlocks = ({ blocks }: BilledRequest) =>
					blocks.map(({ source, messageIndex, block: { cache_control, ...block } }) => ({
						source,
						messageIndex,
						block,
					}));
				expect(JSON.stringify(promptBlocks(after).slice(0, -1))).toBe(JSON.stringify(promptBlocks(before)));
				expect(after.usage.cache_read_input_tokens).toBe(tokensThrough(before, before.blocks.length - 1));
			} else {
				const replacement = declaration(after);
				expect(replacement).toMatchObject(updated);
				expect(before.rawBody.toString().replace(JSON.stringify(original), JSON.stringify(replacement))).toBe(
					after.rawBody.toString(),
				);
			}
			expect(after.rawBody.toString()).toContain("[Folded context");

			await resumed.prompt("Continue with the existing summary.");
			const continued = simulator.requests.at(-1);
			expect(continued?.body.tools).toEqual(after.body.tools);
			expect(continued?.blocks.filter(({ block }) => block.type === "tool_addition")).toHaveLength(
				transcriptChanges ? 1 : 0,
			);
			expect(continued?.usage.cache_read_input_tokens).toBeGreaterThanOrEqual(
				tokensThrough(after, after.blocks.length - 1),
			);
		} finally {
			legacy.mockRestore();
		}
	},
);
