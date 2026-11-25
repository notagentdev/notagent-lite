import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getAgentPaths } from "../../src/config/index.ts";
import type { ExtensionAPI, InlineExtension } from "../../src/extensions/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { fixture, piped } from "../cli/fixture.ts";
import { mcpPeer, tool } from "../mcp/peer.ts";
import { type BilledRequest, startAnthropicSimulator } from "./anthropic-simulator.ts";
import { formatRow, frameTokens, totals } from "./metrics.ts";
import { MODEL_ID, STEP_MS } from "./session.ts";

afterEach(() => vi.unstubAllEnvs());

const directName = "mcp__direct__stable";
const lateName = "mcp__late__lookup";
const updatedName = "mcp__late__updated";
const scriptTool = (code: string) => ({ toolCalls: [{ name: "codemode", input: { code } }] });

async function measure(withMcp: boolean): Promise<BilledRequest[]> {
	const cli = await fixture();
	vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", join(cli.cwd, "home"));
	const gate = Promise.withResolvers<void>();
	const direct = await mcpPeer([tool("stable")]);
	const late = await mcpPeer([tool("lookup")], { initialize: gate.promise });
	const reconnected = await mcpPeer([tool("stable"), tool("additional")]);
	let api: ExtensionAPI | undefined;
	let directOpens = 0;
	const simulator = await startAnthropicSimulator({
		stepMs: STEP_MS,
		script: ({ index }) => {
			switch (index) {
				case 1:
					return scriptTool(withMcp ? `return (await tools.${lateName}({})).content[0].text` : 'return "lookup"');
				case 3:
					return scriptTool(withMcp ? `return (await tools.${updatedName}({})).content[0].text` : 'return "updated"');
				case 5:
					return scriptTool(withMcp ? `return (await tools.${directName}({})).content[0].text` : 'return "stable"');
				default:
					return { text: "Turn complete" };
			}
		},
	});
	const paths = getAgentPaths(cli.agentDir);
	await mkdir(cli.agentDir, { recursive: true });
	await writeFile(
		join(cli.agentDir, "models.json"),
		JSON.stringify({
			providers: { anthropic: { baseUrl: simulator.url, apiKey: "simulation-key" } },
		}),
	);
	await writeFile(paths.settings, JSON.stringify({ compaction: { enabled: false }, contextFolding: false }));
	const extensions: InlineExtension[] = [
		{
			name: "monitor",
			factory: (pi) => {
				api = pi;
			},
		},
	];
	if (withMcp) {
		await writeFile(
			paths.mcp,
			JSON.stringify({
				mcpServers: {
					direct: { command: "in-memory-fixture", exposure: "direct", description: "Stable direct fixture" },
					late: { command: "in-memory-fixture", description: "Late catalogue fixture" },
				},
			}),
		);
		extensions.push({
			name: "mcp",
			builtin: true,
			replaceable: true,
			factory: createMcpExtension({
				agentDir: cli.agentDir,
				homedir: cli.cwd,
				createTransport: ({ name }) =>
					name === "late" ? late.client : ++directOpens === 1 ? direct.client : reconnected.client,
			}),
		});
	}
	const input = piped();
	const run = cli.run(
		[
			"--mode",
			"rpc",
			"--no-session",
			"--offline",
			"--provider",
			"anthropic",
			"--model",
			MODEL_ID,
			"--tools",
			"+codemode",
			"--append-system-prompt",
			"Static cache fixture context. ".repeat(180),
		],
		{ stdin: input, extensionFactories: extensions, modelOptions: {} },
	);
	const inventory = () => api?.getAllTools().map(({ name }) => name);
	let turn = 0;
	const prompt = async (message: string) => {
		input.write(`${JSON.stringify({ type: "prompt", id: String(++turn), message })}\n`);
		await vi.waitFor(
			() => {
				const ended = run.stdout
					.text()
					.split("\n")
					.filter((line) => line.startsWith("{") && JSON.parse(line).type === "agent_end");
				expect(ended).toHaveLength(turn);
			},
			{ timeout: 4000 },
		);
	};
	try {
		await prompt("Begin the cache fixture");
		if (withMcp) expect(inventory()).not.toContain(lateName);
		gate.resolve();
		if (withMcp) await vi.waitFor(() => expect(inventory()).toContain(lateName));
		await prompt("Look up the first entry");
		if (withMcp) {
			await late.change([tool("updated")]);
			await direct.change([tool("stable", "Changed remote description"), tool("new")]);
			await vi.waitFor(() => {
				expect(inventory()).toContain(updatedName);
				expect(inventory()).not.toContain(lateName);
				expect(direct.listed()).toBe(2);
			});
		}
		await prompt("Look up the updated entry");
		if (withMcp) await direct.server.close();
		await prompt("Look up the stable entry again");
		if (withMcp) {
			expect(late.calls()).toBe(2);
			expect(directOpens).toBe(2);
			expect(reconnected.calls()).toBe(1);
		}
		expect(simulator.errors).toEqual([]);
		return simulator.requests;
	} finally {
		gate.resolve();
		input.end();
		try {
			expect(await run.done, run.stderr.text()).toBe(0);
		} finally {
			await Promise.all([simulator.close(), direct.server.close(), late.server.close(), reconnected.server.close()]);
		}
	}
}

it("keeps serialized provider tools and system bytes stable through MCP late arrival, refresh and reconnect", async () => {
	const plain = await measure(false);
	const mcp = await measure(true);
	const prefix = (request: BilledRequest) => JSON.stringify([request.body.tools, request.body.system]);
	const first = mcp[0];
	if (!first) throw new Error("Expected an initial provider request");
	expect(prefix(first)).toContain(directName);
	expect(prefix(first)).toContain('"name":"codemode"');
	expect(prefix(first)).not.toContain(lateName);
	expect(prefix(first)).not.toContain("Untrusted peer instructions");
	for (const run of [plain, mcp]) {
		expect(run).toHaveLength(7);
		expect(new Set(run.map(prefix)).size).toBe(1);
		for (const request of run.slice(1)) {
			expect(request.usage.cache_read_input_tokens).toBeGreaterThanOrEqual(frameTokens(request));
		}
	}
	console.log(formatRow("Without MCP", totals(plain)));
	console.log(formatRow("MCP through code mode", totals(mcp), totals(plain)));
}, 15_000);
