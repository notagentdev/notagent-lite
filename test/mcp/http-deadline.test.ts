import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { secureFetch } from "../../src/mcp/network.ts";
import { McpServerConnection } from "../../src/mcp/runtime.ts";
import { closeConnection, connectionOptions, tempMcpDir } from "./fixture.ts";
import { tool } from "./peer.ts";

afterEach(() => vi.restoreAllMocks());

function scaleDeadlines() {
	const abortTimeout = AbortSignal.timeout.bind(AbortSignal);
	const timeout = globalThis.setTimeout;
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => abortTimeout(ms === 60_000 || ms === 15_000 ? 120 : ms));
	vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
		timeout(callback, ms === 60_000 || ms === 15_000 ? 120 : ms, ...args),
	);
}

it.each(["SSE body", "JSON headers"])(
	"uses the server call timeout for delayed %s and keeps server events flowing",
	async (reply) => {
		scaleDeadlines();
		const events = Promise.withResolvers<ServerResponse>();
		let updated = false;
		const server = createServer(async (request, response) => {
			if (request.method === "GET") {
				response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s" });
				response.write(": open\n\n");
				events.resolve(response);
				return;
			}
			if (request.method === "DELETE") {
				response.writeHead(204).end();
				return;
			}
			let body = "";
			for await (const chunk of request) body += chunk;
			const rpc = JSON.parse(body);
			const payload = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
			const json = (result: unknown) =>
				response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s" }).end(payload(result));
			switch (rpc.method) {
				case "initialize":
					json({
						protocolVersion: "2025-11-25",
						capabilities: { tools: { listChanged: true } },
						serverInfo: { name: "http", version: "1" },
					});
					break;
				case "notifications/initialized":
					response.writeHead(202).end();
					break;
				case "tools/list":
					json({ tools: [tool(updated ? "changed" : "slow")] });
					break;
				case "tools/call": {
					const result = { content: [{ type: "text", text: "done" }] };
					if (reply === "SSE body") {
						response.writeHead(200, { "content-type": "text/event-stream" });
						response.write(": working\n\n");
						await delay(260);
						response.end(`data: ${payload(result)}\n\n`);
					} else {
						await delay(260);
						json(result);
					}
					break;
				}
				default:
					response.writeHead(400).end();
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("Missing test server port");
		const options = connectionOptions(await tempMcpDir());
		const connection = new McpServerConnection({
			...options,
			entry: {
				name: "http",
				scope: "global",
				source: "test",
				config: {
					url: `http://127.0.0.1:${address.port}/mcp`,
					timeout: reply === "SSE body" ? 10 : 90,
				},
			},
		});
		try {
			await connection.open();
			const stream = await events.promise;
			await expect(connection.callTool("slow", {}, {})).resolves.toMatchObject({
				result: { content: [{ type: "text", text: "done" }] },
			});
			updated = true;
			expect(stream.destroyed).toBe(false);
			stream.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
			await vi.waitFor(() => expect([...connection.tools.keys()]).toEqual(["changed"]));
		} finally {
			await closeConnection(connection, options.log);
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		}
	},
);

it("times out stalled headers and stalled OAuth bodies", async () => {
	scaleDeadlines();
	const never = new Promise<Response>(() => undefined);
	await expect(secureFetch(() => never)("https://test.invalid/")).rejects.toMatchObject({ name: "TimeoutError" });
	const stream = new ReadableStream<Uint8Array>();
	await expect(
		secureFetch(async () => new Response(stream), undefined, true)("https://test.invalid/"),
	).rejects.toMatchObject({ name: "TimeoutError" });
});

it("follows same-origin redirects only for requests without credentials", async () => {
	const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.pathname === "/mcp") return new Response(null, { status: 307, headers: { location: "/mcp/" } });
		if (url.pathname === "/external") return Response.redirect("https://elsewhere.invalid/mcp", 302);
		return Response.json({ method: init?.method, body: init?.body });
	});
	const request = secureFetch(fetcher);
	const url = "https://test.invalid/mcp";
	const init = { method: "POST", body: "fixture" };
	expect(await (await request(url, init)).json()).toEqual(init);
	expect(fetcher).toHaveBeenCalledTimes(2);
	for (const header of ["Authorization", "Cookie", "X-API-Key"]) {
		fetcher.mockClear();
		await expect(request(url, { ...init, headers: { [header]: "fixture-auth" } })).rejects.toThrow("redirect refused");
		expect(fetcher).toHaveBeenCalledTimes(1);
	}
	fetcher.mockClear();
	await expect(request("https://test.invalid/external")).rejects.toThrow("redirect refused");
	expect(fetcher).toHaveBeenCalledTimes(1);
	fetcher.mockClear();
	const oauth = secureFetch(fetcher, undefined, true);
	await expect(oauth(url, init)).rejects.toThrow("redirect refused");
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(await (await oauth(url)).json()).toEqual({});
});
