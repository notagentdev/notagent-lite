import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { afterEach, expect, it, vi } from "vitest";
import { McpServerConnection } from "../../src/mcp/runtime.ts";
import { createMcpToolDefinition } from "../../src/mcp/tools.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import { closeConnection, connectionOptions, tempMcpDir } from "./fixture.ts";
import { mcpPeer, tool } from "./peer.ts";

const script = fileURLToPath(new URL("./stdio-fixture.ts", import.meta.url));
afterEach(() => vi.unstubAllEnvs());

async function stdio(mode: string, startTimeoutMs?: number, env = {}) {
	const options = connectionOptions(await tempMcpDir());
	const models = await ModelRuntime.create({ modelsPath: null, providerFactories: {} });
	const connection = new McpServerConnection({
		...options,
		credentialEnvironment: await models.credentialEnvironment(),
		startTimeoutMs,
		entry: {
			name: "fixture",
			scope: "global",
			source: "test",
			config: {
				command: process.execPath,
				args: ["--experimental-strip-types", script, mode],
				env: { MCP_TEST_EXPLICIT: `\${MCP_TEST_SOURCE}`, ...env },
			},
		},
	});
	return {
		connection,
		dispose: async () => {
			await closeConnection(connection, options.log);
			await models.close();
		},
	};
}

it("drains flooded stderr, keeps its tail and strips provider credentials before applying explicit env", async () => {
	vi.stubEnv("OPENAI_API_KEY", "model-only-fixture");
	vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
	const { connection, dispose } = await stdio("flood");
	try {
		await connection.open();
		const { result } = await connection.callTool("fixture", {}, {});
		expect(result.content).toEqual([{ type: "text", text: '{"providerSecret":null,"configured":"explicit-fixture"}' }]);
		// The answer on stdout can arrive before the flooded stderr is read to its end.
		await vi.waitFor(() => expect(connection.stderr).toContain("tail marker"));
		expect(connection.stderr?.length).toBeLessThanOrEqual(8192);
	} finally {
		await dispose();
	}
});

it("bounds startup when a stdio server never answers and retains the final stderr", async () => {
	vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
	const { connection, dispose } = await stdio("never", 500);
	try {
		await expect(connection.open()).rejects.toThrow();
		expect(connection.state).toBe("failed");
		expect(connection.stderr).toContain("tail marker");
	} finally {
		await dispose();
	}
});

it("reports a peer that exits mid-call without replaying the tool", async () => {
	vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
	const { connection, dispose } = await stdio("dies");
	try {
		await connection.open();
		await expect(connection.callTool("fixture", {}, { timeoutMs: 2000 })).rejects.toThrow(/closed/i);
		expect(connection.state).toBe("disconnected");
	} finally {
		await dispose();
	}
});

it("refreshes a stdio catalogue and rejects a withdrawn tool with its original name", async () => {
	vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
	const { connection, dispose } = await stdio("change");
	try {
		await connection.open();
		await connection.callTool("fixture", {}, {});
		await vi.waitFor(() => expect([...connection.tools.keys()]).toEqual(["new"]));
		await expect(connection.callTool("fixture", {}, {})).rejects.toThrow("fixture/fixture");
	} finally {
		await dispose();
	}
});

it.skipIf(process.platform === "win32")(
	"stops a stdio process group when its grandchild keeps protocol pipes open",
	async () => {
		vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
		const { connection, dispose } = await stdio("grandchild");
		let pid = 0;
		try {
			await connection.open();
			await vi.waitFor(() => {
				pid = Number(/grandchild=(\d+)/.exec(connection.stderr ?? "")?.[1] ?? 0);
				expect(pid).toBeGreaterThan(0);
			});
		} finally {
			await dispose();
		}
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
		expect(connection.state).toBe("disconnected");
	},
);

it("bounds an HTTP initialized acknowledgement that never answers", async () => {
	const options = connectionOptions(await tempMcpDir());
	let initialized = false;
	const fetch: McpFetch = async (url, init) => {
		const rpc = JSON.parse(String(init?.body));
		if (rpc.method === "notifications/initialized") {
			initialized = true;
			return new Promise((resolve, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
			);
		}
		return Response.json({
			jsonrpc: "2.0",
			id: rpc.id,
			result: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				serverInfo: { name: "http-fixture", version: "1" },
			},
		});
	};
	const connection = new McpServerConnection({
		...options,
		fetch,
		startTimeoutMs: 150,
		entry: { name: "fixture", scope: "global", source: "test", config: { url: "https://fixture.invalid/mcp" } },
	});
	try {
		await expect(connection.open()).rejects.toThrow(/timeout/i);
		expect(initialized).toBe(true);
	} finally {
		await closeConnection(connection, options.log);
	}
});

it("coalesces overlapping catalogue refreshes and caps what one server can declare", async () => {
	const ready = Promise.withResolvers<void>();
	let block = false;
	const peer = await mcpPeer(
		[...Array(130).keys()].map((index) => tool(`tool${index}`, "d".repeat(1500))),
		{
			list: async () => {
				if (block) await ready.promise;
			},
		},
	);
	const options = connectionOptions(await tempMcpDir());
	const publications: string[][] = [];
	const connection = new McpServerConnection({
		...options,
		createTransport: () => peer.client,
		change: (current) => {
			if (current.state === "connected") publications.push([...current.tools.keys()]);
		},
		entry: { name: "fixture", scope: "global", source: "test", config: { url: "https://fixture.invalid/mcp" } },
	});
	try {
		await connection.open();
		expect(connection.tools.size).toBe(128);
		expect(connection.omitted).toBe(true);
		const first = connection.tools.get("tool0");
		if (!first) throw new Error("Missing fixture tool");
		expect(
			createMcpToolDefinition({ name: first.name, tool: first, connection, exposure: "direct", saveOutput: vi.fn() })
				.description,
		).toHaveLength(1024);
		block = true;
		await peer.change([tool("old")]);
		await vi.waitFor(() => expect(peer.listed()).toBe(2));
		await peer.change([tool("new")]);
		await peer.change([tool("newest")]);
		ready.resolve();
		await vi.waitFor(() => expect([...connection.tools.keys()]).toEqual(["newest"]));
		expect(publications.slice(1)).toEqual([["old"], ["newest"]]);
		expect(peer.listed()).toBe(3);
	} finally {
		ready.resolve();
		await closeConnection(connection, options.log);
	}
});

it("closes an expired HTTP session before reconnecting and reports a tool replay", async () => {
	const options = connectionOptions(await tempMcpDir());
	let sessions = 0;
	const requests: string[] = [];
	const fetch: McpFetch = async (url, init) => {
		const token = new Headers(init?.headers).get("mcp-session-id");
		if (init?.method === "GET") return new Response(null, { status: 405 });
		if (init?.method === "DELETE") {
			requests.push(`delete ${token}`);
			return new Response(null, { status: 204 });
		}
		const rpc = JSON.parse(String(init?.body));
		const reply = (result: unknown, headers?: Record<string, string>) =>
			Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers });
		switch (rpc.method) {
			case "initialize":
				sessions++;
				requests.push(`initialize ${sessions}`);
				return reply(
					{
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					},
					{ "mcp-session-id": String(sessions) },
				);
			case "notifications/initialized":
				return new Response(null, { status: 202 });
			case "tools/list":
				return reply({ tools: [tool("fixture")] });
			case "tools/call":
				requests.push(`call ${token}`);
				return token === "1"
					? new Response(null, { status: 404 })
					: reply({ content: [{ type: "text", text: "done" }] });
			default:
				throw new Error(`Unexpected request ${rpc.method}`);
		}
	};
	const connection = new McpServerConnection({
		...options,
		fetch,
		startTimeoutMs: 1000,
		entry: { name: "fixture", scope: "global", source: "test", config: { url: "https://fixture.invalid/mcp" } },
	});
	try {
		await expect(connection.callTool("fixture", {}, {})).resolves.toMatchObject({ repeated: true });
		expect(requests).toEqual(["initialize 1", "call 1", "delete 1", "initialize 2", "call 2"]);
	} finally {
		await closeConnection(connection, options.log);
	}
	expect(requests.at(-1)).toBe("delete 2");
});

it("publishes recent catalogues and bounds listing while notifications keep arriving", async () => {
	let revision = 0;
	const peer = await mcpPeer([tool("v0")], { list: () => delay(10) });
	const options = connectionOptions(await tempMcpDir());
	const connection = new McpServerConnection({
		...options,
		createTransport: () => peer.client,
		entry: {
			name: "loop",
			scope: "global",
			source: "test",
			config: { command: "fixture" },
		},
	});
	await connection.open();
	const timer = setInterval(() => void peer.change([tool(`v${++revision}`)]), 5);
	try {
		await delay(650);
		const [name] = connection.tools.keys();
		const published = Number(name?.slice(1));
		expect(published).toBeGreaterThan(revision / 2);
		expect(peer.listed()).toBeGreaterThan(2);
		expect(peer.listed()).toBeLessThanOrEqual(4);
	} finally {
		clearInterval(timer);
		await closeConnection(connection, options.log);
	}
});

it("paces stdio listings even when every tools/list triggers another notification", async () => {
	vi.stubEnv("MCP_TEST_SOURCE", "explicit-fixture");
	const { connection, dispose } = await stdio("list-loop");
	try {
		await connection.open();
		await delay(600);
		const lists = connection.stderr?.match(/list started/g) ?? [];
		expect(lists.length).toBeGreaterThan(2);
		expect(lists.length).toBeLessThanOrEqual(4);
		expect([...connection.tools.keys()][0]).toMatch(/^v[2-4]$/);
	} finally {
		await dispose();
	}
});

it("preserves ordinary diagnostics while redacting referenced values from stderr", async () => {
	vi.stubEnv("MCP_TEST_SOURCE", "secret-fixture-value");
	vi.stubEnv("MCP_TEST_SHORT", "short");
	const { connection, dispose } = await stdio("never", 500, {
		NODE_ENV: "e",
		MCP_TEST_ORDINARY: "ordinary-marker",
		MCP_TEST_SHORT: "$MCP_TEST_SHORT",
	});
	try {
		await expect(connection.open()).rejects.toThrow("The operation was aborted due to timeout");
		expect(connection.stderr).toContain("tail marker ordinary-marker short [redacted]");
		expect(connection.stderr).not.toContain("secret-fixture-value");
	} finally {
		await dispose();
	}
});

it("keeps the server log level and logger and encodes the message once", async () => {
	const peer = await mcpPeer([]);
	const options = connectionOptions(await tempMcpDir());
	const connection = new McpServerConnection({
		...options,
		createTransport: () => peer.client,
		entry: {
			name: "logs",
			scope: "global",
			source: "test",
			config: { command: "fixture" },
		},
	});
	try {
		await connection.open();
		await peer.server.send({
			jsonrpc: "2.0",
			method: "notifications/message",
			params: {
				level: "error",
				logger: "db",
				data: { detail: "query failed" },
			},
		});
		await options.log.settled();
		expect(JSON.parse((await readFile(options.log.path, "utf8")).trim())).toMatchObject({
			server: "logs",
			event: "server",
			level: "error",
			logger: "db",
			message: '{"detail":"query failed"}',
		});
	} finally {
		await closeConnection(connection, options.log);
	}
});

it("redacts a literal credential header and keeps a literal Accept header in diagnostics", async () => {
	const options = connectionOptions(await tempMcpDir());
	const connection = new McpServerConnection({
		...options,
		fetch: async () => {
			throw new Error("Could not use application/json with fixture-credential");
		},
		entry: {
			name: "headers",
			scope: "global",
			source: "test",
			config: {
				url: "https://fixture.invalid/mcp",
				headers: { Accept: "application/json", "X-API-Key": "fixture-credential" },
			},
		},
	});
	try {
		await expect(connection.open()).rejects.toThrow("Could not use application/json with [redacted]");
		await options.log.settled();
		expect(await readFile(options.log.path, "utf8")).toContain(
			'"message":"Could not use application/json with [redacted]"',
		);
	} finally {
		await closeConnection(connection, options.log);
	}
});
