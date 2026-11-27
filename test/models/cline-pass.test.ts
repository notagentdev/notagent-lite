import { InMemoryCredentialStore, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { ModelRuntime } from "../../src/models/index.ts";

const provider = "cline-pass";
const baseUrl = "https://api.cline.bot/api/v1";
const key = "fixture-cline-key";
const authContext = (env: Record<string, string> = {}) => ({
	env: async (name: string) => env[name],
	fileExists: async () => false,
});

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const catalog = [
	[
		"deepseek-v4.1-flash-1017",
		"DeepSeek V4.1 Flash 1017",
		1_000_000,
		384_000,
		true,
		["none", null, null, null, "high", null, null],
	],
	["qwen3.8-max", "Qwen3.8 Max", 1_000_000, 131_072, true, [null, "minimal", "low", "medium", "high", "xhigh", null]],
	["kimi-k3", "Kimi K3", 1_048_576, 943_718, true, ["none", null, "low", null, "high", null, "max"]],
	["deepseek-v4-pro", "DeepSeek V4 Pro", 1_048_576, 384_000, false, ["none", null, null, null, "high", "xhigh", null]],
	[
		"minimax-m3.1-flash",
		"MiniMax M3.1 Flash",
		1_048_576,
		524_288,
		true,
		["none", null, "low", "medium", "high", "xhigh", "max"],
	],
	["minimax-m3", "MiniMax M3", 1_048_576, 512_000, true, ["none", null, null, null, "high", null, null]],
	["mimo-v2.5-pro", "MiMo-V2.5-Pro", 1_050_000, 131_072, false, ["none", null, null, null, "high", null, null]],
	["mimo-v2.5", "MiMo-V2.5", 1_050_000, 131_072, true, ["none", null, null, null, "high", null, null]],
] as const;

it("lists ClinePass as a built-in with all eight models and their catalog fields", async () => {
	const runtime = await ModelRuntime.create({ authContext: authContext({ CLINE_API_KEY: key }) });
	try {
		expect(runtime.getProviders()).toContainEqual(
			expect.objectContaining({ id: provider, name: "ClinePass", baseUrl }),
		);
		const models = catalog.map(([id, name, contextWindow, maxTokens, image, map]) =>
			expect.objectContaining({
				id: `${provider}/${id}`,
				name,
				api: "openai-completions",
				provider,
				baseUrl,
				reasoning: true,
				input: image ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens,
				thinkingLevelMap: Object.fromEntries(levels.map((level, index) => [level, map[index]])),
			}),
		);
		expect(runtime.getModels(provider)).toEqual(models);
		expect(runtime.getAvailableSnapshot().filter((model) => model.provider === provider)).toEqual(models);
	} finally {
		await runtime.close();
	}
});

it("reports ClinePass as unconfigured without a key and prompts for the labeled secret on login", async () => {
	const runtime = await ModelRuntime.create({ selectedProvider: provider, authContext: authContext() });
	try {
		expect(await runtime.checkAuth(provider)).toBeUndefined();
		expect(runtime.getProviderAuthStatus(provider)).toEqual({ configured: false });
		expect(runtime.getProvider(provider)?.auth.apiKey?.name).toBe("Cline API key");
		expect(await runtime.getAvailable(provider)).toEqual([]);
		expect(runtime.isUsingSubscription(provider)).toBe(false);
		const prompt = vi.fn(async () => key);
		await runtime.login(provider, "api_key", { prompt, notify: vi.fn() });
		expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ type: "secret", message: "Enter Cline API key" }));
		expect(runtime.getProviderAuthStatus(provider)).toMatchObject({ configured: true, source: "stored" });
		expect(runtime.isUsingSubscription(provider)).toBe(true);
		await runtime.logout(provider);
		expect(runtime.isUsingSubscription(provider)).toBe(false);
	} finally {
		await runtime.close();
	}
});

it("includes CLINE_API_KEY in the credential environment even when another provider is selected", async () => {
	const runtime = await ModelRuntime.create({ selectedProvider: "openai", authContext: authContext() });
	try {
		expect(await runtime.credentialEnvironment()).toContain("CLINE_API_KEY");
	} finally {
		await runtime.close();
	}
});

const wireCases = [
	{ id: "minimax-m3.1-flash", reasoning: "off", effort: "none" },
	{ id: "qwen3.8-max", reasoning: "minimal", effort: "minimal" },
	{ id: "minimax-m3.1-flash", reasoning: "low", effort: "low" },
	{ id: "minimax-m3.1-flash", reasoning: "medium", effort: "medium" },
	{ id: "minimax-m3.1-flash", reasoning: "high", effort: "high" },
	{ id: "minimax-m3.1-flash", reasoning: "xhigh", effort: "xhigh" },
	{ id: "minimax-m3.1-flash", reasoning: "max", effort: "max" },
	{ id: "kimi-k3", reasoning: "medium", effort: "high" },
	{ id: "qwen3.8-max", reasoning: "off", effort: "minimal" },
	{ id: "qwen3.8-max", reasoning: "max", effort: "xhigh" },
] satisfies { id: string; reasoning: ModelThinkingLevel; effort: string }[];

it.each(wireCases)(
	"streams $id with $effort reasoning when $reasoning is requested",
	async ({ id, reasoning, effort }) => {
		const runtime = await ModelRuntime.create({
			selectedProvider: provider,
			authContext: authContext({ CLINE_API_KEY: key }),
		});
		try {
			const modelId = `${provider}/${id}`;
			const model = runtime.getModel(provider, modelId);
			if (!model) throw new Error(`Missing model ${modelId}`);
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				const chunk = {
					id: "response",
					object: "chat.completion.chunk",
					created: 0,
					model: modelId,
					choices: [{ index: 0, delta: { content: "ClinePass response" }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			});
			const response = await runtime.completeSimple(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{ fetch, reasoning: reasoning === "off" ? undefined : reasoning },
			);
			expect(response).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ClinePass response" }] });
			expect(fetch).toHaveBeenCalledTimes(1);
			const request = fetch.mock.calls[0];
			if (!request) throw new Error("Missing chat-completions request");
			const [url, options] = request;
			expect(String(url)).toBe(`${baseUrl}/chat/completions`);
			expect(options?.method).toBe("POST");
			expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${key}`);
			expect(JSON.parse(String(options?.body))).toMatchObject({ model: modelId, reasoning_effort: effort });
		} finally {
			await runtime.close();
		}
	},
);

it.each([
	["kimi-coding", "KIMI_API_KEY"],
	["cline-pass", "CLINE_API_KEY"],
	["zai", "ZAI_API_KEY"],
	["zai-coding-cn", "ZAI_CODING_CN_API_KEY"],
])("counts the %s plan when its key is in use", async (id, variable) => {
	const env: Record<string, string> = {};
	const runtime = await ModelRuntime.create({ selectedProvider: id, authContext: authContext(env) });
	try {
		expect(await runtime.checkAuth(id)).toBeUndefined();
		expect(runtime.isUsingSubscription(id)).toBe(false);
		env[variable] = key;
		expect(await runtime.checkAuth(id)).toMatchObject({ type: "api_key", source: variable });
		expect(runtime.isUsingOAuth(id)).toBe(false);
		expect(runtime.isUsingSubscription(id)).toBe(true);
		delete env[variable];
		await runtime.setRuntimeApiKey(id, key);
		expect(runtime.isUsingSubscription(id)).toBe(true);
		await runtime.removeRuntimeApiKey(id);
		expect(runtime.isUsingSubscription(id)).toBe(false);
	} finally {
		await runtime.close();
	}
});

it("preserves subscription detection for Kimi Coding OAuth and keeps ordinary API keys billable", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("kimi-coding", async () => ({
		type: "oauth",
		access: "fixture-access",
		refresh: "fixture-refresh",
		expires: Date.now() + 3_600_000,
	}));
	const runtime = await ModelRuntime.create({
		credentials,
		authContext: authContext({ OPENAI_API_KEY: key }),
	});
	try {
		expect(runtime.isUsingOAuth("kimi-coding")).toBe(true);
		expect(runtime.isUsingSubscription("kimi-coding")).toBe(true);
		expect(runtime.hasConfiguredAuth("openai")).toBe(true);
		expect(runtime.isUsingSubscription("openai")).toBe(false);
	} finally {
		await runtime.close();
	}
});
