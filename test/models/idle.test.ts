import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { ModelRuntime, type StreamOptions } from "../../src/models/index.ts";
import { required } from "../core/fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const chunk = (delta: object, finish: string | null = null) =>
	`data: ${JSON.stringify({ id: "r", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** An OpenAI-compatible server and one request to it. */
async function request(answer: (response: ServerResponse) => void, idle: StreamOptions["idle"], signal?: AbortSignal) {
	let closed = false;
	const server = createServer((incoming, response) => {
		incoming.resume();
		response.on("close", () => {
			closed = true;
		});
		answer(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const directory = await mkdtemp(join(tmpdir(), "nal-idle-"));
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
	});
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	const local = { api: "openai-completions", baseUrl, apiKey: "key", models: [{ id: "m" }] };
	await writeFile(join(directory, "models.json"), JSON.stringify({ providers: { local } }));
	const runtime = await ModelRuntime.create({ agentDir: directory, providerFactories: {} });
	const events: AssistantMessageEvent["type"][] = [];
	const stream = runtime.streamSimple(
		required(runtime.getModel("local", "m")),
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{ idle, signal, maxRetries: 0 },
	);
	for await (const event of stream) events.push(event.type);
	return { message: await stream.result(), events, wasClosed: () => closed };
}

function keepAlive(response: ServerResponse) {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	const timer = setInterval(() => response.write(": keep-alive\n\n"), 20);
	response.on("close", () => clearInterval(timer));
}

it("ends a stream that sends only keep-alive lines, keeps its text and closes the connection", async () => {
	const { message, events, wasClosed } = await request(
		(response) => {
			keepAlive(response);
			response.write(chunk({ content: "partial" }));
		},
		{ eventMs: 200 },
	);
	expect(message).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("Stream timeout: no model output for 0.2 seconds"),
		content: [{ type: "text", text: "partial" }],
	});
	expect(events.at(-1)).toBe("error");
	await expect.poll(wasClosed).toBe(true);
});

it("counts from the last output, so a slow stream that goes on is not ended", async () => {
	const { message } = await request(
		(response) => {
			keepAlive(response);
			let left = 6;
			const timer = setInterval(() => {
				if (left-- > 0) response.write(chunk({ content: "x" }));
				else {
					clearInterval(timer);
					response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
				}
			}, 100);
		},
		{ eventMs: 400 },
	);
	expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "xxxxxx" }] });
});

it("applies the limit to a server that does not answer, and zero means without end", async () => {
	const late = (response: ServerResponse) => {
		setTimeout(() => {
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(`${chunk({ content: "late" })}${chunk({}, "stop")}data: [DONE]\n\n`);
		}, 2500);
	};
	const [short, endless] = await Promise.all([
		request(late, { dataMs: 1000, eventMs: 1000 }),
		request(late, { dataMs: 0, eventMs: 0 }),
	]);
	expect(short.message).toMatchObject({ stopReason: "error", content: [] });
	expect(endless.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "late" }] });
});

it("still reports a request that the user stopped as aborted", async () => {
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 150);
	const { message } = await request(keepAlive, { eventMs: 5000 }, stop.signal);
	expect(message.stopReason).toBe("aborted");
});
