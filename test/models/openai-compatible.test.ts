import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential, Provider } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { ModelRuntime } from "../../src/models/index.ts";
import {
	customOpenAIProvider,
	displayName,
	isLoopback,
	lmStudioProvider,
	normalizeBaseUrl,
	ollamaDetailsFromShow,
	ollamaProvider,
	serverRoot,
} from "../../src/models/openai-compatible.ts";

type Route = (body: unknown, request: IncomingMessage) => { status?: number; json?: unknown };

const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of servers.splice(0)) await close();
});

/** A local server that answers the given routes (`GET /path` or `POST /path`) and records the requests. */
async function fakeServer(routes: Record<string, Route>) {
	const seen: { route: string; authorization?: string }[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		let text = "";
		request.on("data", (chunk) => {
			text += chunk;
		});
		request.on("end", () => {
			const route = `${request.method} ${request.url}`;
			seen.push({ route, authorization: request.headers.authorization });
			const handler = routes[route];
			const answer = handler ? handler(text ? JSON.parse(text) : undefined, request) : { status: 404 };
			response.writeHead(answer.status ?? 200, { "Content-Type": "application/json" });
			response.end(answer.json === undefined ? "" : JSON.stringify(answer.json));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(() => new Promise((resolve) => server.close(() => resolve())));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** Runs the provider's catalog refresh against `baseUrl` and returns the chat models it published. */
async function refresh(provider: Provider, credential?: Credential, baseUrl?: string) {
	if (!provider.refreshModels) throw new Error(`${provider.id} has no refresh`);
	await provider.refreshModels({
		credential,
		baseUrl,
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async (publication) => {
			publication.update?.();
			return true;
		},
	});
	return provider.getModels();
}

const local: Credential = { type: "api_key", key: "local" };

it("reads addresses the way users type them and finds the native API beside /v1", () => {
	expect(
		[
			"http://127.0.0.1:11434/v1",
			"http://localhost:1234/v1",
			"http://[::1]:8080/v1",
			"https://models.example.com/v1",
			"http://192.168.1.10:1234/v1",
		].map(isLoopback),
	).toEqual([true, true, true, false, false]);
	expect(normalizeBaseUrl("localhost:1234")).toBe("http://localhost:1234/v1");
	expect(normalizeBaseUrl("http://localhost:1234/")).toBe("http://localhost:1234/v1");
	expect(normalizeBaseUrl("https://gateway.example.com/openai/v1")).toBe("https://gateway.example.com/openai/v1");
	expect(normalizeBaseUrl("   ")).toBeUndefined();
	expect(serverRoot("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434");
	expect(serverRoot("https://gateway.example.com/openai")).toBe("https://gateway.example.com/openai");
	expect(displayName("qwen3-coder:30b")).toBe("Qwen3 Coder 30b");
	expect(ollamaDetailsFromShow({ capabilities: ["embedding"] }).chats).toBe(false);
	expect(ollamaDetailsFromShow({})).toEqual({ chats: true });
});

it("lists Ollama's chat models with their windows and thinking, and only the loaded ones while one is loaded", async () => {
	let loaded: string[] = [];
	const server = await fakeServer({
		"GET /api/tags": () => ({
			json: { models: [{ model: "qwen3:8b" }, { name: "nomic-embed-text" }, { model: "llama3:8b" }] },
		}),
		"GET /api/ps": () => ({ json: { models: loaded.map((model) => ({ model })) } }),
		"POST /api/show": (body) => {
			const model = (body as { model: string }).model;
			if (model === "qwen3:8b")
				return {
					json: { capabilities: ["completion", "thinking"], model_info: { "qwen3.context_length": 40_960 } },
				};
			if (model === "nomic-embed-text") return { json: { capabilities: ["embedding"] } };
			return { status: 500 };
		},
	});
	const models = await refresh(ollamaProvider(), local, `${server.url}/v1`);
	expect(models).toEqual([
		expect.objectContaining({
			id: "qwen3:8b",
			name: "Qwen3 8b",
			api: "openai-completions",
			provider: "ollama",
			baseUrl: `${server.url}/v1`,
			reasoning: true,
			thinkingLevelMap: { minimal: null },
			contextWindow: 40_960,
			maxTokens: 40_960,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}),
		// Unreadable details keep the model with the small fallback window.
		expect.objectContaining({ id: "llama3:8b", reasoning: true, contextWindow: 32_768 }),
	]);
	// The placeholder key is never sent.
	expect(server.seen.every(({ authorization }) => authorization === undefined)).toBe(true);
	loaded = ["llama3:8b"];
	expect((await refresh(ollamaProvider(), local, `${server.url}/v1`)).map(({ id }) => id)).toEqual(["llama3:8b"]);
});

it("lists LM Studio's loaded chat models with their load-time window, and falls back to /v1/models", async () => {
	const server = await fakeServer({
		"GET /api/v0/models": () => ({
			json: {
				data: [
					{ id: "qwen", type: "llm", state: "loaded", loaded_context_length: 8_192, max_context_length: 32_768 },
					{ id: "embed", type: "embeddings", state: "loaded" },
					{ id: "idle", type: "llm", state: "not-loaded" },
				],
			},
		}),
	});
	const models = await refresh(lmStudioProvider(), { type: "api_key", key: "secret" }, `${server.url}/v1`);
	expect(models).toEqual([expect.objectContaining({ id: "qwen", provider: "lmstudio", contextWindow: 8_192 })]);
	// A key the user stored is sent as a bearer token.
	expect(server.seen[0]?.authorization).toBe("Bearer secret");
	const older = await fakeServer({ "GET /v1/models": () => ({ json: { data: [{ id: "old-build-model" }] } }) });
	expect((await refresh(lmStudioProvider(), local, `${older.url}/v1`)).map(({ id }) => id)).toEqual([
		"old-build-model",
	]);
});

it("offers nothing for a local runtime nobody started and reports a custom address that does not answer", async () => {
	const stopped = await fakeServer({});
	const port = new URL(stopped.url).port;
	await servers.pop()?.();
	expect(await refresh(ollamaProvider(), local, `http://127.0.0.1:${port}/v1`)).toEqual([]);
	await expect(
		refresh(customOpenAIProvider(), {
			type: "api_key",
			key: "secret",
			env: { baseUrl: "http://models.invalid/v1" },
		}),
	).rejects.toThrow("Custom (OpenAI-compatible) is not reachable at http://models.invalid/v1");
});

it("lists a custom instance from the address stored at login and keeps the full effort range", async () => {
	const server = await fakeServer({ "GET /v1/models": () => ({ json: { data: [{ id: "gateway-model" }] } }) });
	const prompts: string[] = [];
	const answers = [server.url.replace("http://", ""), ""];
	const provider = customOpenAIProvider();
	const credential = await provider.auth.apiKey?.login?.({
		signal: new AbortController().signal,
		prompt: async (prompt) => {
			prompts.push(prompt.message);
			return answers.shift() ?? "";
		},
	} as Parameters<NonNullable<NonNullable<Provider["auth"]["apiKey"]>["login"]>>[0]);
	expect(prompts).toEqual([
		"Enter the base URL (for example http://localhost:8080/v1)",
		"Enter Custom (OpenAI-compatible) API key (leave empty if the server needs none)",
	]);
	expect(credential).toEqual({ type: "api_key", key: "local", env: { baseUrl: `${server.url}/v1` } });
	const models = await refresh(provider, credential);
	expect(models).toEqual([expect.objectContaining({ id: "gateway-model", provider: "custom", reasoning: true })]);
	expect(models[0]?.thinkingLevelMap).toBeUndefined();
});

it("composes the three providers into the runtime, activated only by a credential or an environment key", async () => {
	const env: Record<string, string> = { OLLAMA_API_KEY: "key" };
	const runtime = await ModelRuntime.create({
		authContext: { env: async (name: string) => env[name], fileExists: async () => false },
	});
	try {
		const ids = runtime.getProviders().map(({ id }) => id);
		expect(ids).toEqual(expect.arrayContaining(["ollama", "lmstudio", "custom"]));
		for (const id of ["ollama", "lmstudio", "custom"]) expect(runtime.getProvider(id)?.auth.apiKey).toBeDefined();
		expect(await runtime.checkAuth("ollama")).toMatchObject({ type: "api_key" });
		expect(await runtime.checkAuth("lmstudio")).toBeUndefined();
		// Without CUSTOM_BASE_URL an ambient key authorizes nothing.
		env.CUSTOM_API_KEY = "key";
		expect(await runtime.checkAuth("custom")).toBeUndefined();
	} finally {
		await runtime.close();
	}
});

it("lists models through the runtime for an environment key, a models.json address and an ambient custom instance", async () => {
	const ollama = await fakeServer({
		"GET /api/tags": () => ({ json: { models: [{ model: "qwen3:8b" }] } }),
		"GET /api/ps": () => ({ json: { models: [] } }),
		"POST /api/show": () => ({ json: { capabilities: ["completion"] } }),
	});
	const custom = await fakeServer({ "GET /v1/models": () => ({ json: { data: [{ id: "gateway-model" }] } }) });
	const agentDir = await mkdtemp(join(tmpdir(), "nal-local-"));
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { ollama: { baseUrl: `${ollama.url}/v1` } } }),
	);
	const env: Record<string, string> = {
		OLLAMA_API_KEY: "key",
		CUSTOM_API_KEY: "key",
		CUSTOM_BASE_URL: custom.url,
	};
	const runtime = await ModelRuntime.create({
		agentDir,
		allowModelNetwork: true,
		authContext: { env: async (name: string) => env[name], fileExists: async () => false },
	});
	try {
		expect(runtime.getModels("ollama").map(({ id, baseUrl }) => [id, baseUrl])).toEqual([
			["qwen3:8b", `${ollama.url}/v1`],
		]);
		expect(runtime.getModels("custom").map(({ id, baseUrl }) => [id, baseUrl])).toEqual([
			["gateway-model", `${custom.url}/v1`],
		]);
	} finally {
		await runtime.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("shows a server's models right after login when the runtime may use the network", async () => {
	const server = await fakeServer({ "GET /v1/models": () => ({ json: { data: [{ id: "gateway-model" }] } }) });
	const answers = [server.url, ""];
	const runtime = await ModelRuntime.create({
		modelsPath: null,
		allowModelNetwork: true,
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	try {
		expect(runtime.getModels("custom")).toEqual([]);
		await runtime.login("custom", "api_key", {
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
		} as Parameters<ModelRuntime["login"]>[2] & object);
		expect(runtime.getModels("custom").map(({ id }) => id)).toEqual(["gateway-model"]);
	} finally {
		await runtime.close();
	}
});
