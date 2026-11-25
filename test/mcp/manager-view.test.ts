import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { getAgentPaths } from "../../src/config/index.ts";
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
