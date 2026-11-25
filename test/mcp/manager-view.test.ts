import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, it, vi } from "vitest";
import { getAgentPaths, getPiCompatibilityPaths, getProjectPaths } from "../../src/config/index.ts";
import { loadMcpConfig } from "../../src/mcp/config.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { showMcpMenu } from "../../src/ui/index.ts";
import { fixture } from "../core/fixture.ts";
import { start } from "../modes/interactive/harness.ts";
import { tempMcpDir } from "./fixture.ts";
import { mcpPeer, tool } from "./peer.ts";

it("updates the terminal manager when a server finishes connecting and saves a disable action", async () => {
	const agentDir = await tempMcpDir();
	const path = getAgentPaths(agentDir).mcp;
	await writeFile(path, JSON.stringify({ extra: true, mcpServers: { docs: { command: "fixture" } } }));
	const initialize = Promise.withResolvers<void>();
	const peer = await mcpPeer([tool("read")], { initialize: initialize.promise });
	const { runtime } = await fixture([], {
		extensions: [
			{
				name: "mcp",
				factory: createMcpExtension({
					agentDir,
					homedir: agentDir,
					managerView: showMcpMenu,
					createTransport: () => peer.client,
				}),
			},
		],
	});
	const { terminal, see, quit } = await start(runtime);
	try {
		terminal.enter("/mcp");
		await see("docs · connecting · codemode");
		initialize.resolve();
		await see("docs · connected · codemode");
		terminal.key("\r");
		await see("MCP server docs");
		await see("Disable");
		terminal.key("\x1b[B");
		terminal.key("\x1b[B");
		terminal.key("\r");
		await see("docs · disabled · codemode");
		expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
			extra: true,
			mcpServers: {
				docs: { enabled: false },
			},
		});
		terminal.key("\x1b");
	} finally {
		initialize.resolve();
		await quit();
	}
});

it.each(["user", "project"] as const)(
	"saves only the edited field for a pi %s server and inherits later source edits",
	async (scope) => {
		const agentDir = await tempMcpDir();
		const home = await tempMcpDir();
		const [user] = getPiCompatibilityPaths({ homedir: home });
		const writeSource = async (path: string) => {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, JSON.stringify({ mcpServers: { docs: { command: "old", exposure: "direct" } } }));
		};
		if (scope === "user") await writeSource(user.mcp);
		const { runtime, cwd } = await fixture([], {
			projectTrusted: true,
			extensions: [
				{
					name: "mcp",
					factory: createMcpExtension({
						agentDir,
						homedir: home,
						createTransport: async () => (await mcpPeer([])).client,
						managerView: async () => "Disable",
					}),
				},
			],
		});
		const [, project] = getPiCompatibilityPaths({ cwd, homedir: home });
		const source = scope === "user" ? user.mcp : project.mcp;
		const destination = scope === "user" ? getAgentPaths(agentDir).mcp : getProjectPaths(cwd).mcp;
		if (scope === "project") {
			await writeSource(source);
			await runtime.reload();
		}
		const { terminal, quit } = await start(runtime);
		try {
			terminal.enter("/mcp docs");
			await vi.waitFor(async () =>
				expect(JSON.parse(await readFile(destination, "utf8"))).toEqual({ mcpServers: { docs: { enabled: false } } }),
			);
			await writeFile(source, JSON.stringify({ mcpServers: { docs: { command: "new", exposure: "deferred" } } }));
			const loaded = await loadMcpConfig({ cwd, agentDir, homedir: home, projectTrusted: true });
			expect(loaded.servers).toEqual([
				expect.objectContaining({
					source,
					override: destination,
					config: { command: "new", exposure: "deferred", enabled: false },
				}),
			]);
		} finally {
			await quit();
		}
	},
);
