import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const mode = process.argv[2];
if (mode === "grandchild") {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
	process.stderr.write(`grandchild=${child.pid}\n`);
}
if (mode === "flood" || mode === "never") {
	process.stderr.write(`${"A".repeat(128 * 1024)}tail marker\n`);
}
if (mode === "never") {
	process.stderr.write(
		`tail marker ${process.env.MCP_TEST_ORDINARY} ${process.env.MCP_TEST_SHORT} ${process.env.MCP_TEST_EXPLICIT}\n`,
	);
}
const terminal = createInterface({ input: process.stdin });
let revision = 0;
terminal.on("line", (line) => {
	const message = JSON.parse(line);
	if (mode === "never" || message.id === undefined) return;
	let result: unknown;
	switch (message.method) {
		case "initialize":
			result = {
				protocolVersion: "2025-11-25",
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: "stdio-fixture", version: "1" },
			};
			break;
		case "tools/list":
			if (mode === "list-loop") {
				process.stderr.write("list started\n");
				process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
				result = { tools: [{ name: `v${++revision}`, inputSchema: { type: "object" } }] };
				break;
			}
			result = { tools: [{ name: revision ? "new" : "fixture", inputSchema: { type: "object" } }] };
			break;
		case "tools/call":
			if (mode === "dies") process.exit(17);
			if (mode === "env") {
				const keys = process.argv.slice(3);
				result = {
					content: [
						{
							type: "text",
							text: JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null]))),
						},
					],
				};
				break;
			}
			if (mode === "change") {
				revision++;
				process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
			}
			result = {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							providerSecret: process.env.OPENAI_API_KEY ?? null,
							configured: process.env.MCP_TEST_EXPLICIT ?? null,
						}),
					},
				],
			};
			break;
		default:
			throw new Error(`Unexpected ${message.method}`);
	}
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
});
