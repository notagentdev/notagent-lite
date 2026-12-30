import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AuthContext,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	type Model,
	type OAuthLoginCallbacks,
	type Provider,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, vi } from "vitest";
import { login, logout, ModelRegistry, ModelRuntime, resolveCliModel } from "../../src/models/index.ts";

const context = { systemPrompt: "stable", messages: [], tools: [] };
const authContext: AuthContext = {
	env: async (name) =>
		name === "TEST_KEY" ? "environment-key" : name === "TEST_HEADER" ? "environment-header" : undefined,
	fileExists: async () => false,
};
const dirs: string[] = [];

async function modelsFile(contents: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "nal-models-"));
	dirs.push(dir);
	await writeFile(join(dir, "models.json"), contents);
	return dir;
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Expected a model");
	return value;
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("model catalogs", () => {
	it("looks up a real built-in without refreshing the full catalog", async () => {
		const runtime = await ModelRuntime.create({ authContext });
		const expected = getBuiltinModel("openai", "gpt-6.2-sol");
		expect(expected).toBeDefined();
		expect(runtime.getModel("openai", "gpt-6.2-sol")).toMatchObject({
			id: expected.id,
			api: expected.api,
			contextWindow: expected.contextWindow,
		});
	});

	it("only composes the requested factory for an explicit model and reuses the catalog", async () => {
		const first = fauxProvider({ provider: "first", models: [{ id: "test" }] });
		const second = fauxProvider({ provider: "second" });
		const read = vi.spyOn(first.provider, "getAllModels");
		const wanted = vi.fn(() => first.provider);
		const unrelated = vi.fn(() => second.provider);
		const runtime = await ModelRuntime.create({ providerFactories: { first: wanted, second: unrelated }, authContext });
		expect(wanted).not.toHaveBeenCalled();
		const selected = await resolveCliModel({ cliProvider: "FIRST", cliModel: "test", modelRuntime: runtime });
		expect(selected.model?.id).toBe("test");
		expect((await resolveCliModel({ cliModel: "first/test", modelRuntime: runtime })).model?.provider).toBe("first");
		expect(runtime.getModel("first", "test")).toBe(selected.model);
		expect(wanted).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledTimes(1);
		expect(unrelated).not.toHaveBeenCalled();
		expect(runtime.getModels()).toHaveLength(2);
		expect(runtime.getModels()).toHaveLength(2);
		expect(unrelated).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("loads BOM and comments, composes user models and overrides, and stages reloads", async () => {
		const faux = fauxProvider({ provider: "test", models: [{ id: "base", reasoning: true }] });
		const agentDir = await modelsFile(`\uFEFF{
			// A bare URL in a string and a block comment.
			"providers": {
				"test": { "baseUrl": "https://user.test/v1", "apiKey": "$TEST_KEY",
					"headers": {"x-user": "value"}, "compat": { "supportsStore": false },
					"models": [{"id": "extra", "reasoning": true, "headers": {"x-env": "${"$"}{TEST_HEADER}"}}],
					"modelOverrides": {"base": {"name": "Override", "cost": {"input": 7}, "headers": {"x-model": "base"}}}
				},
				/* This is a new provider. */
				"local": {"api": "openai-completions", "baseUrl": "http://localhost:8000/", "apiKey": "local-key",
					"models": [{"id": "server/model"}]}
			}
		}`);
		const runtime = await ModelRuntime.create({
			agentDir,
			providerFactories: { test: () => faux.provider },
			authContext,
		});
		const registry = new ModelRegistry(runtime);
		expect(registry.getError()).toBeUndefined();
		const local = required(registry.find("local", "server/model"));
		expect(local).toMatchObject({
			baseUrl: "http://localhost:8000/",
			input: ["text"],
			maxTokens: 16384,
			contextWindow: 128000,
		});
		expect(registry.getAvailable().map(({ id }) => id)).toEqual(["base", "extra", local.id]);
		expect(registry.find("test", "base")).toMatchObject({
			name: "Override",
			cost: { input: 7 },
			compat: { supportsStore: false },
		});
		const extra = required(registry.find("test", "extra"));
		expect(await registry.getApiKeyAndHeaders(extra)).toMatchObject({
			ok: true,
			apiKey: "environment-key",
			headers: { "x-user": "value", "x-env": "environment-header" },
		});
		expect(
			(await resolveCliModel({ cliProvider: "local", cliModel: "server/model", modelRuntime: runtime })).model,
		).toBe(local);
		expect((await registry.refresh()).errors.size).toBe(0);
		expect(registry.getAvailable().map(({ id }) => id)).toEqual(["base", "extra", "server/model"]);
		await writeFile(join(agentDir, "models.json"), "broken");
		await registry.refresh();
		expect(registry.getError()).toContain("models.json");
		expect(registry.getAll().map(({ id }) => id)).toEqual(["base"]);
		expect(registry.find("test", "base")?.name).not.toBe("Override");
	});

	it.each([
		'{"providers": []}',
		'{"providers":{"bad":{"models":[{"id":"missing-transport"}]}}}',
		'{"providers":{"bad":{"api":"openai-responses","baseUrl":"https://test.invalid","models":[{"id":"one","maxTokens":0}]}}}',
		'{"providers":{"bad":{"oauth":"radius"}}}',
	])("reports invalid models.json and discards the user provider for %s", async (contents) => {
		const agentDir = await modelsFile(contents);
		const runtime = await ModelRuntime.create({ agentDir, providerFactories: {}, authContext });
		expect(runtime.getError()).toContain(join(agentDir, "models.json"));
		expect(runtime.getProviders()).toEqual([]);
	});

	it("keeps the other providers when values of two are wrong and names both", async () => {
		const provider = (contextWindow: unknown) => ({
			api: "openai-completions",
			baseUrl: "https://good.invalid",
			models: [{ id: "model", contextWindow }],
		});
		const agentDir = await modelsFile(
			JSON.stringify({
				providers: { a: provider(1000), b: provider("128k"), c: { oauth: "radius" }, d: provider(2000) },
			}),
		);
		const runtime = await ModelRuntime.create({ agentDir, providerFactories: {}, authContext });
		expect(runtime.getModels().map(({ provider }) => provider)).toEqual(["a", "d"]);
		expect(runtime.getError()).toMatch(/Provider "b".*contextWindow[\s\S]*Provider "c"/);
	});

	it("discards only the provider whose configured model cannot inherit a transport", async () => {
		const empty = fauxProvider({ provider: "empty" });
		const agentDir = await modelsFile(
			JSON.stringify({
				providers: {
					good: { api: "openai-completions", baseUrl: "https://good.invalid", models: [{ id: "good" }] },
					empty: { models: [{ id: "invalid" }] },
				},
			}),
		);
		const runtime = await ModelRuntime.create({
			agentDir,
			providerFactories: {
				empty: () => ({ ...empty.provider, baseUrl: undefined, getModels: () => [], getAllModels: () => [] }),
			},
			authContext,
		});
		expect(runtime.getModels().map(({ provider }) => provider)).toEqual(["good"]);
		expect(runtime.getError()).toContain('Model "empty/invalid" requires api and baseUrl');
		expect(runtime.getProvider("good")).toBeDefined();
	});

	it("refreshes only the requested extension catalog and caches its published models", async () => {
		const faux = fauxProvider({ provider: "dynamic", models: [{ id: "before" }] });
		const base = faux.getModel();
		const unused = vi.fn(() => faux.provider);
		const runtime = await ModelRuntime.create({ providerFactories: { unused }, authContext });
		const refreshModels = vi.fn(async ({ allowNetwork }: { allowNetwork: boolean }) => [
			{ ...base, id: allowNetwork ? "after" : "cached" },
		]);
		runtime.registerProvider("dynamic", {
			api: base.api,
			baseUrl: base.baseUrl,
			apiKey: "test",
			models: [base],
			streamSimple: faux.provider.streamSimple,
			refreshModels,
		});
		expect(runtime.getModels("dynamic").map(({ id }) => id)).toEqual(["before"]);
		const result = await runtime.refresh({ providers: ["dynamic"], allowNetwork: true });
		expect(result).toEqual({ aborted: false, errors: new Map() });
		expect(refreshModels.mock.calls.map(([refresh]) => refresh.allowNetwork)).toEqual([false, true]);
		expect(runtime.getModels("dynamic").map(({ id }) => id)).toEqual(["after"]);
		expect(runtime.getAvailableSnapshot().map(({ id }) => id)).toEqual(["after"]);
		expect(unused).not.toHaveBeenCalled();
	});

	it("resolves a gateway raw ID when its namesake provider lacks credentials", async () => {
		const named = fauxProvider({ provider: "named", models: [{ id: "id" }] });
		const gateway = fauxProvider({ provider: "gateway", models: [{ id: "named/id" }] });
		const runtime = await ModelRuntime.create({
			providerFactories: {
				named: () => ({ ...named.provider, auth: { apiKey: { name: "Key", resolve: async () => undefined } } }),
				gateway: () => gateway.provider,
			},
			authContext,
		});
		const result = await resolveCliModel({ cliModel: "named/id", modelRuntime: runtime });
		expect(result.model).toBe(gateway.getModel());
	});

	it("uses a lazy pi-ai transport for a custom endpoint and resolves command credentials at request time", async () => {
		const agentDir = await modelsFile(
			JSON.stringify({
				providers: {
					local: {
						api: "openai-completions",
						baseUrl: "https://example.invalid/v1",
						apiKey: "!echo configured-key",
						models: [{ id: "server" }],
					},
				},
			}),
		);
		const runtime = await ModelRuntime.create({ agentDir, providerFactories: {}, authContext });
		const model = required(runtime.getModel("local", "server"));
		const fetch = vi.fn<NonNullable<NonNullable<Parameters<ModelRuntime["streamSimple"]>[2]>["fetch"]>>();
		fetch.mockImplementation(async () => {
			const delta = {
				id: "response",
				object: "chat.completion.chunk",
				created: 0,
				model: "server",
				choices: [{ index: 0, delta: { content: "custom endpoint" }, finish_reason: "stop" }],
			};
			return new Response(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const result = await runtime.completeSimple(
			model,
			{
				messages: [{ role: "user", content: "hello", timestamp: 0 }],
			},
			{ fetch },
		);
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "custom endpoint" }] });
		const call = required(fetch.mock.calls[0]);
		expect(String(call[0])).toBe("https://example.invalid/v1/chat/completions");
		expect(new Headers(call[1]?.headers).get("authorization")).toBe("Bearer configured-key");
	});

	it("restores each lower layer and runs a custom extension stream", async () => {
		const faux = fauxProvider({ provider: "test", models: [{ id: "base" }] });
		const base = faux.getModel();
		const agentDir = await modelsFile(
			JSON.stringify({
				providers: {
					test: {
						baseUrl: "https://user.test",
						apiKey: "user",
						headers: { "X-Precedence": "user" },
						modelOverrides: { base: { name: "User override" } },
					},
				},
			}),
		);
		const runtime = await ModelRuntime.create({
			agentDir,
			providerFactories: { test: () => faux.provider },
			authContext,
		});
		const registry = new ModelRegistry(runtime);
		const custom = vi.fn(faux.provider.streamSimple);
		registry.registerProvider("test", {
			api: base.api,
			baseUrl: "https://extension.test",
			apiKey: "extension",
			authHeader: true,
			headers: { "x-precedence": "extension" },
			models: [{ ...base, baseUrl: undefined, name: "Extension name" }],
			streamSimple: custom,
		});
		registry.registerProvider("test", { name: "Extension", apiKey: undefined });
		expect(registry.getRegisteredProviderIds()).toEqual(["test"]);
		expect(registry.getProviderDisplayName("test")).toBe("Extension");
		const model = required(registry.find("test", "base"));
		expect(model).toMatchObject({ name: "User override", baseUrl: "https://extension.test" });
		expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
			ok: true,
			apiKey: "extension",
			headers: { Authorization: "Bearer extension", "x-precedence": "extension" },
		});
		faux.setResponses([fauxAssistantMessage("custom")]);
		expect((await registry.streamSimple(model, context).result()).content).toEqual([{ type: "text", text: "custom" }]);
		expect(custom).toHaveBeenCalledOnce();

		const native: Provider = { ...faux.provider, name: "Native", getModels: () => [base], getAllModels: () => [base] };
		registry.registerProvider(native);
		expect(registry.getRegisteredNativeProvider("test")).toBe(native);
		expect(registry.getRegisteredProviderConfig("test")).toBeUndefined();
		expect(registry.getProviderDisplayName("test")).toBe("Native");
		expect(registry.find("test", "base")?.baseUrl).toBe(base.baseUrl);
		registry.unregisterProvider("test");
		expect(registry.find("test", "base")).toMatchObject({ baseUrl: "https://user.test", name: "User override" });
		await writeFile(join(agentDir, "models.json"), '{"providers":{}}');
		await registry.refresh();
		expect(registry.find("test", "base")).toEqual(base);
	});

	it("keeps the prior provider when registration is invalid and removes extension-only models", async () => {
		const faux = fauxProvider({ provider: "extension" });
		const runtime = await ModelRuntime.create({ providerFactories: {}, authContext });
		runtime.registerProvider(faux.provider);
		expect(() => runtime.registerProvider("extension", { streamSimple: faux.provider.streamSimple })).toThrow(
			"requires api",
		);
		expect(() =>
			runtime.registerProvider("extension", { models: [{ ...faux.getModel(), api: undefined, baseUrl: undefined }] }),
		).toThrow("requires api and baseUrl");
		expect(runtime.getModel("extension", faux.getModel().id)).toBeDefined();
		runtime.unregisterProvider("extension");
		expect(runtime.getProvider("extension")).toBeUndefined();
		expect(runtime.getModels()).toEqual([]);
	});
});

describe("streaming and auth", () => {
	it("composes request hooks, preserves the input, and sends the same payload across repeat requests", async () => {
		const faux = fauxProvider({ provider: "stream" });
		const results: unknown[] = [];
		const fakeResponse = { status: 200, headers: { "x-response": "seen" } };
		const streamEvent = { type: "vendor.delta" };
		const record: FauxResponseFactory = async (transcript, options, state, model) => {
			const payload = { messages: transcript.messages };
			results.push(await options?.onPayload?.(payload, model));
			expect(options?.headers).toMatchObject({ "x-key": "override", "X-Delete": null, "x-added": "yes" });
			expect(options?.apiKey).toBe("inline");
			await options?.onResponse?.(fakeResponse, model);
			await options?.onProviderStreamEvent?.(streamEvent, model);
			return fauxAssistantMessage(`output ${state.callCount}`);
		};
		faux.setResponses([record, record]);
		const beforeProviderRequest = vi.fn((payload: unknown) => ({ replacement: payload }));
		const beforeProviderHeaders = vi.fn((headers: Record<string, string | null>) => {
			headers["X-Delete"] = null;
			headers["x-added"] = "yes";
		});
		const afterProviderResponse = vi.fn();
		const providerStreamEvent = vi.fn();
		const runtime = await ModelRuntime.create({
			providerFactories: { stream: () => faux.provider },
			authContext,
			observers: { beforeProviderRequest, beforeProviderHeaders, afterProviderResponse, providerStreamEvent },
		});
		const model = faux.getModel();
		const options = {
			apiKey: "inline",
			headers: { "x-key": "override", "x-delete": "original" },
			onPayload: (payload: unknown) => ({ wrapped: payload }),
		};
		for (let iteration = 0; iteration < 2; iteration++) {
			const stream = runtime.streamSimple(model, context, options);
			const events = [];
			for await (const event of stream) events.push(event.type);
			expect(events.at(-1)).toBe("done");
		}
		expect(options.headers["x-delete"]).toBe("original");
		expect(results).toHaveLength(2);
		expect(JSON.stringify(results[0])).toBe(JSON.stringify(results[1]));
		expect(results[0]).toMatchObject({ replacement: { wrapped: { messages: [{ role: "system" }] } } });
		expect(beforeProviderHeaders).toHaveBeenCalledTimes(2);
		expect(afterProviderResponse).toHaveBeenCalledWith(fakeResponse, model);
		expect(providerStreamEvent).toHaveBeenCalledWith(streamEvent, model);
	});

	it("resolves compatibility headers for an unconfigured provider", async () => {
		const base = fauxProvider({ provider: "no-auth" }).getModel();
		const runtime = await ModelRuntime.create({ providerFactories: {}, authContext });
		runtime.registerProvider("no-auth", {
			api: base.api,
			headers: { "x-provider": "$TEST_HEADER" },
			models: [{ ...base, headers: { "x-model": "$TEST_KEY" } }],
		});
		const registry = new ModelRegistry(runtime);
		const model = required(registry.find("no-auth", base.id));
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({
			ok: true,
			headers: { "x-provider": "environment-header", "x-model": "environment-key" },
		});
		runtime.registerProvider("no-auth", { authHeader: true });
		expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
			ok: false,
			error: 'No API key found for "no-auth"',
		});
	});

	it("reports missing auth, observer errors and cancellations through the stream", async () => {
		const faux = fauxProvider({ provider: "test" });
		const runtime = await ModelRuntime.create({
			providerFactories: {},
			authContext,
			observers: {
				beforeProviderHeaders: () => {
					throw new Error("header failed");
				},
			},
		});
		runtime.registerProvider({
			...faux.provider,
			auth: {
				apiKey: {
					name: "Key",
					resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined),
				},
			},
		});
		const model = faux.getModel();
		const stream = runtime.streamSimple(model, context);
		const events = [];
		for await (const event of stream) events.push(event.type);
		expect(events).toEqual(["error"]);
		expect(await stream.result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider is not configured: test",
		});
		expect(await runtime.completeSimple(model, context, { apiKey: "inline" })).toMatchObject({
			errorMessage: "header failed",
		});
		expect(await runtime.completeSimple(model, context, { signal: AbortSignal.abort() })).toMatchObject({
			stopReason: "aborted",
		});
		expect(faux.state.callCount).toBe(0);
	});

	it("Scopes a virtual route and carries state through retry and continuation", async () => {
		const faux = fauxProvider({ provider: "test", models: [{ id: "first", reasoning: true }, { id: "second" }] });
		const runtime = await ModelRuntime.create({ providerFactories: { test: () => faux.provider }, authContext });
		const registry = new ModelRegistry(runtime);
		const first = faux.getModel();
		const second = required(faux.getModel("second"));
		const route = vi
			.fn()
			.mockReturnValueOnce({ model: first, thinkingLevel: "max", state: { request: 1 } })
			.mockReturnValueOnce({ model: second, thinkingLevel: "high" })
			.mockReturnValueOnce({ model: { ...first, id: "missing" }, thinkingLevel: "off" });
		registry.registerVirtualModel({
			provider: "selected",
			id: "smart",
			name: "Smart",
			thinkingLevels: ["low", "high"],
			route,
		});
		const model = required(registry.find("selected", "smart"));
		expect(registry.getAvailable()).toContain(model);
		expect(registry.hasConfiguredAuth(model)).toBe(true);
		expect(() =>
			registry.registerVirtualModel({ provider: first.provider, id: first.id, name: "Duplicate", route }),
		).toThrow("conflicts");
		faux.setResponses([fauxAssistantMessage("first route")]);
		const beforeDispatch = vi.fn();
		expect(
			await runtime.completeSimple(model, context, {
				route: { reason: "user" },
				reasoning: "medium",
				beforeDispatch,
			}),
		).toMatchObject({ stopReason: "stop", model: "first" });
		expect(beforeDispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				model: first,
				thinkingLevel: "high",
				state: { request: 1 },
			}),
			context,
		);
		const previous = {
			...fauxAssistantMessage("previous"),
			provider: first.provider,
			model: first.id,
			thinkingLevel: "low" as const,
		};
		const failed = { ...previous, stopReason: "error" as const, errorMessage: "retry" };
		faux.setResponses([
			(transcript, options, state, physical: Model<string>) => {
				expect(physical.id).toBe("second");
				expect(physical.baseUrl).toBe(second.baseUrl);
				expect(transcript.messages).toContain(previous);
				expect(options?.reasoning).toBeUndefined();
				expect(options?.apiKey).toBeUndefined();
				expect(options?.headers).not.toHaveProperty("x-virtual");
				expect(options?.env).toBeUndefined();
				expect(options?.maxTokens).toBe(second.maxTokens);
				return fauxAssistantMessage("routed");
			},
		]);
		expect(
			await runtime
				.streamSimple(
					model,
					{ ...context, messages: [previous] },
					{
						route: { reason: "retry", failed },
						baseUrl: "https://selected.invalid",
						apiKey: "virtual-key",
						env: { TEST_KEY: "virtual-env" },
						headers: { "x-virtual": "private" },
						maxTokens: second.maxTokens * 2,
					},
				)
				.result(),
		).toMatchObject({ stopReason: "stop", model: "second" });
		expect(route).toHaveBeenLastCalledWith(
			expect.objectContaining({
				reason: "retry",
				state: { request: 1 },
				previous: { model: first, thinkingLevel: "low" },
				failed: { model: first, thinkingLevel: "low", message: failed },
			}),
		);
		expect(await runtime.completeSimple(model, context)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("unknown physical model"),
		});
		registry.unregisterVirtualModel("selected", "smart");
		expect(registry.find("selected", "smart")).toBeUndefined();
	});

	it("persists native OAuth login, applies its account endpoint and restores logout", async () => {
		const credentials = new InMemoryCredentialStore();
		const faux = fauxProvider({ provider: "oauth", models: [{ id: "first" }] });
		const onAuth = vi.fn();
		const onPrompt = vi.fn(async () => "access");
		const notify = vi.fn();
		const oauth = {
			name: "Fake OAuth",
			isSubscription: true,
			async login(callbacks: Parameters<NonNullable<Provider["auth"]["oauth"]>["login"]>[0]) {
				callbacks.notify({ type: "auth_url", url: "https://login.invalid" });
				return {
					type: "oauth" as const,
					access: await callbacks.prompt({ type: "text", message: "Code" }),
					refresh: "refresh",
					expires: Number.MAX_SAFE_INTEGER,
				};
			},
			async refresh(token: Parameters<NonNullable<Provider["auth"]["oauth"]>["refresh"]>[0]) {
				return token;
			},
			async toAuth(token: Parameters<NonNullable<Provider["auth"]["oauth"]>["toAuth"]>[0]) {
				return { apiKey: token.access, baseUrl: "https://account.invalid" };
			},
		};
		const runtime = await ModelRuntime.create({ providerFactories: {}, authContext, credentials });
		runtime.registerProvider({ ...faux.provider, auth: { oauth } });
		expect(runtime.getOAuthProviders().map(({ id }) => id)).toEqual(["oauth"]);
		expect(
			await login(runtime, "oauth", { onAuth, onPrompt, onDeviceCode: notify, onSelect: async () => undefined }),
		).toMatchObject({ type: "oauth", access: "access" });
		expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url: "https://login.invalid" }));
		expect(onPrompt).toHaveBeenCalledWith(expect.objectContaining({ message: "Code" }));
		expect(await credentials.read("oauth")).toMatchObject({ access: "access" });
		expect(runtime.isUsingSubscription("oauth")).toBe(true);
		faux.setResponses([
			(transcript, options, state, model) => {
				expect(options?.apiKey).toBe("access");
				expect(model.baseUrl).toBe("https://account.invalid");
				return fauxAssistantMessage("token used");
			},
		]);
		expect((await runtime.completeSimple(faux.getModel(), context)).stopReason).toBe("stop");
		await logout(runtime, "oauth");
		expect(await credentials.read("oauth")).toBeUndefined();
		expect(runtime.getAvailableSnapshot()).toEqual([]);
		expect(runtime.isUsingOAuth("oauth")).toBe(false);
	});

	it("adapts legacy extension OAuth callbacks and applies its model projection", async () => {
		const faux = fauxProvider({ provider: "legacy", models: [{ id: "model" }] });
		const credentials = new InMemoryCredentialStore();
		const runtime = await ModelRuntime.create({ providerFactories: {}, authContext, credentials });
		const base = faux.getModel();
		const login = async (callbacks: OAuthLoginCallbacks) => {
			callbacks.onAuth({ url: "https://legacy.invalid" });
			const access = await callbacks.onPrompt({ message: "Legacy code" });
			return { access, refresh: "legacy-refresh", expires: Number.MAX_SAFE_INTEGER };
		};
		runtime.registerProvider("legacy", {
			api: base.api,
			baseUrl: base.baseUrl,
			models: [base],
			streamSimple: faux.provider.streamSimple,
			oauth: {
				name: "Legacy OAuth",
				login,
				refreshToken: async (token) => token,
				getApiKey: (token) => token.access,
				modifyModels: (models) => models.map((model) => ({ ...model, contextWindow: 2000 })),
			},
		});
		const notify = vi.fn();
		await runtime.login("legacy", "oauth", { notify, prompt: async () => "legacy-access" });
		expect(notify).toHaveBeenCalledWith({ type: "auth_url", url: "https://legacy.invalid" });
		expect(runtime.getModel("legacy", base.id)?.contextWindow).toBe(2000);
		expect(await runtime.getAuth("legacy")).toMatchObject({ auth: { apiKey: "legacy-access" } });
		await runtime.logout("legacy");
		expect(runtime.getModel("legacy", base.id)?.contextWindow).toBe(base.contextWindow);
	});

	it("keeps a transient API key above both the stored and configured credentials", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("test", async () => ({ type: "api_key", key: "stored" }));
		const runtime = await ModelRuntime.create({ providerFactories: {}, credentials, authContext });
		runtime.registerProvider("test", { apiKey: "configured" });
		const registry = new ModelRegistry(runtime);
		expect(await registry.getApiKeyForProvider("test")).toBe("stored");
		await runtime.setRuntimeApiKey("test", "transient");
		expect(await registry.getApiKeyForProvider("test")).toBe("transient");
		expect(await credentials.read("test")).toMatchObject({ key: "stored" });
		await runtime.removeRuntimeApiKey("test");
		await runtime.logout("test");
		expect(await registry.getApiKeyForProvider("test")).toBe("configured");
	});
});

it("Catalog availability recovers when an environment key becomes available", async () => {
	let key: string | undefined;
	const options = {
		authContext: { ...authContext, env: async (name: string) => (name === "OPENAI_API_KEY" ? key : undefined) },
	};
	const runtime = await ModelRuntime.create(options);
	const registry = new ModelRegistry(runtime);
	expect(await runtime.checkAuth("openai")).toBeUndefined();
	key = "synthetic";
	expect(await runtime.checkAuth("openai")).toBeDefined();
	expect(registry.getAvailable().filter(({ provider }) => provider === "openai")).toEqual(runtime.getModels("openai"));
	const cold = new ModelRegistry(await ModelRuntime.create(options));
	expect(cold.getProviderAuthStatus("openai")).toMatchObject({ configured: true, source: "environment" });
});

it("Removing an override cannot reintroduce a physical and virtual ID collision", async () => {
	const builtIn = fauxProvider({ provider: "example", models: [{ id: "shared" }] });
	const override = fauxProvider({ provider: "example", models: [{ id: "other" }] });
	const runtime = await ModelRuntime.create({ providerFactories: { example: () => builtIn.provider }, authContext });
	runtime.registerProvider(override.provider);
	runtime.registerVirtualModel({
		provider: "example",
		id: "shared",
		name: "Virtual",
		route: () => ({ model: override.getModel(), thinkingLevel: "off" }),
	});
	expect(runtime.getModel("example", "shared")?.api).toBe("pi-virtual");
	runtime.unregisterProvider("example");
	expect(runtime.getModels("example")).toEqual([builtIn.getModel()]);
	expect(
		runtime.getAvailableSnapshot().filter(({ provider, id }) => provider === "example" && id === "shared"),
	).toEqual([]);
});

it("Shutdown rejects late credential transactions and waits for an admitted refresh commit", async () => {
	const credentials = new InMemoryCredentialStore();
	const faux = fauxProvider({ provider: "oauth" });
	const expired = { type: "oauth" as const, access: "expired", refresh: "first", expires: 0 };
	const rotated = { ...expired, access: "current", refresh: "next", expires: Number.MAX_SAFE_INTEGER };
	await credentials.modify("oauth", async () => expired);
	await credentials.modify("late", async () => expired);
	const entered = Promise.withResolvers<void>();
	const allowCommit = Promise.withResolvers<void>();
	const refresh = vi.fn(async () => {
		entered.resolve();
		await allowCommit.promise;
		return rotated;
	});
	const runtime = await ModelRuntime.create({ credentials, providerFactories: {}, authContext });
	runtime.registerProvider({
		...faux.provider,
		refreshModels: async () => undefined,
		auth: {
			oauth: {
				name: "Fixture",
				login: async () => expired,
				refresh,
				toAuth: async ({ access }) => ({ apiKey: access }),
			},
		},
	});
	const request = runtime.refresh({ providers: ["oauth"], allowNetwork: true });
	await entered.promise;
	const finished = vi.fn();
	const closed = runtime.close().then(finished);
	try {
		await expect(runtime.logout("late")).rejects.toThrow("Credential store delete failed");
		await expect(runtime.refresh()).resolves.toMatchObject({ aborted: true });
		expect(finished).not.toHaveBeenCalled();
	} finally {
		allowCommit.resolve();
		await closed;
	}
	await expect(request).resolves.toMatchObject({ aborted: true });
	await expect(credentials.read("oauth")).resolves.toEqual(rotated);
	await expect(credentials.read("late")).resolves.toEqual(expired);
	expect(refresh).toHaveBeenCalledOnce();
});

it("Applies a selected provider's endpoint and output limit when a route stays on that provider", async () => {
	const faux = fauxProvider({ provider: "local" });
	const runtime = await ModelRuntime.create({ providerFactories: { local: () => faux.provider }, authContext });
	const physical = faux.getModel();
	runtime.registerVirtualModel({
		provider: "local",
		id: "selected",
		name: "Virtual",
		route: () => ({ model: physical, thinkingLevel: "off" }),
	});
	faux.setResponses([
		(...args) => {
			const [, options, , model] = args;
			expect(model.baseUrl).toBe("https://selected.invalid");
			expect(options).toMatchObject({
				apiKey: "selected-key",
				headers: { marker: "selected" },
				maxTokens: physical.maxTokens,
			});
			return fauxAssistantMessage("done");
		},
	]);
	await expect(
		runtime.completeSimple(required(runtime.getModel("local", "selected")), context, {
			baseUrl: "https://selected.invalid",
			apiKey: "selected-key",
			headers: { marker: "selected" },
		}),
	).resolves.toMatchObject({ stopReason: "stop" });
});

it("Uses the shared redacted helper failure for models.json credentials", async () => {
	const cmd = process.platform === "win32" ? "!Write-Output private; exit 3" : "!printf private >&2; exit 3";
	const agentDir = await modelsFile(JSON.stringify({ providers: { fixture: { apiKey: cmd } } }));
	const runtime = await ModelRuntime.create({ agentDir, providerFactories: {}, authContext });
	await expect(runtime.getAuth("fixture")).rejects.toMatchObject({
		cause: expect.objectContaining({ message: "Configured credential helper failed (exit 3)" }),
	});
});

it("scopes startup credentials and catalogs while keeping other providers available for named lookup", async () => {
	const selected = fauxProvider({ provider: "wanted" });
	const other = fauxProvider({ provider: "other" });
	const builtIn = vi.fn(() => other.provider);
	const readExtension = vi.spyOn(other.provider, "getAllModels");
	const credentials = new InMemoryCredentialStore();
	const readCredential = vi.spyOn(credentials, "read");
	const listCredentials = vi.spyOn(credentials, "list");
	const env = vi.fn(async (name: string) => (name === "OTHER_API_KEY" ? "unrelated-key" : undefined));
	const agentDir = await modelsFile(
		JSON.stringify({
			providers: {
				wanted: { modelOverrides: {} },
				broken: { apiKey: 123 },
				later: {
					api: "openai-completions",
					baseUrl: "https://local.example",
					models: [{ id: "deferred" }],
				},
			},
		}),
	);
	const runtime = await ModelRuntime.create({
		agentDir,
		selectedProvider: "WANTED",
		providerFactories: { wanted: () => selected.provider, other: builtIn },
		credentials,
		authContext: { ...authContext, env },
	});
	try {
		runtime.validateExtensionRegistrations(new Map([["other", other.provider]]), [], new Map());
		runtime.registerNativeProvider(other.provider);
		expect(runtime.getModels().map(({ provider }) => provider)).toEqual(["wanted"]);
		expect(runtime.getRegisteredProviderIds()).toEqual(["other"]);
		expect(runtime.getError()).toBeUndefined();
		expect(env.mock.calls.flat()).not.toContain("OTHER_API_KEY");
		expect(listCredentials).not.toHaveBeenCalled();
		expect(readCredential.mock.calls.map(([id]) => id)).toEqual(["wanted"]);
		expect(builtIn).not.toHaveBeenCalled();
		expect(readExtension).not.toHaveBeenCalled();
		expect(runtime.getModels("other")).toHaveLength(1);
		expect(readExtension).toHaveBeenCalledTimes(1);
		expect(runtime.getModel("later", "deferred")?.id).toBe("deferred");
		expect(() => runtime.getModels("broken")).toThrow('Provider "broken"');
	} finally {
		await runtime.close();
	}
});

it("collects deferred config references and native provider auth lookups without resolving real credentials", async () => {
	const agentDir = await modelsFile(
		JSON.stringify({
			providers: {
				custom: { apiKey: "$R13_CORP_KEY", headers: { "x-proxy": `Bearer \${R13_CORP_HEADER}` } },
				openai: {
					apiKey: "$R13_TEAM_OPENAI",
					modelOverrides: {
						"some-model": { headers: { "x-test": `\${R13_MODEL_HEADER}` } },
					},
				},
			},
		}),
	);
	const faux = fauxProvider({ provider: "fixture" });
	const models = await ModelRuntime.create({
		agentDir,
		selectedProvider: "fixture",
		providerFactories: { fixture: () => faux.provider },
	});
	const registry = new ModelRegistry(models);
	const native = fauxProvider({ provider: "native-fixture" }).provider;
	try {
		registry.registerProvider({
			...native,
			auth: {
				apiKey: {
					name: "Native fixture",
					resolve: async ({ ctx }) => {
						await ctx.env("R13_NATIVE_KEY");
						return undefined;
					},
				},
			},
		});
		registry.registerProvider("extension-fixture", {
			apiKey: "$R13_EXTENSION_KEY",
			headers: { "x-extra": "$R13_EXTENSION_HEADER" },
		});
		expect(await models.credentialEnvironment()).toEqual(
			expect.arrayContaining([
				"R13_CORP_KEY",
				"R13_CORP_HEADER",
				"R13_TEAM_OPENAI",
				"R13_MODEL_HEADER",
				"R13_NATIVE_KEY",
				"R13_EXTENSION_KEY",
				"R13_EXTENSION_HEADER",
				"AWS_SESSION_TOKEN",
				"AWS_SECRET_ACCESS_KEY",
			]),
		);
	} finally {
		await models.close();
	}
});

it("preserves chat, classifier and image models with the same id and resolves their overrides independently", async () => {
	const agentDir = await modelsFile(
		JSON.stringify({
			providers: {
				home: {
					api: "openai-completions",
					baseUrl: "https://home.test",
					apiKey: "home",
					models: [
						{ id: "gemma4" },
						{ type: "classifier", id: "gemma4", api: "typesafe-system-one", contextWindow: 32768 },
						{ type: "image", id: "gemma4", api: "openrouter-images" },
					],
					modelOverrides: { gemma4: { name: "Chat" } },
					imageModelOverrides: {
						gemma4: { name: "Image", output: ["text", "image"], headers: { "X-Image": "$TEST_HEADER" } },
					},
					classifierModelOverrides: { gemma4: { name: "Decision", contextWindow: 16000, cost: { input: 3 } } },
				},
			},
		}),
	);
	const runtime = await ModelRuntime.create({ agentDir, authContext });
	expect(runtime.getError()).toBeUndefined();
	expect(runtime.getModels("home")).toHaveLength(1);
	expect(runtime.getAllModels("home")).toHaveLength(3);
	expect(runtime.getModel("home", "gemma4")).toMatchObject({ name: "Chat", api: "openai-completions" });
	expect(runtime.getModelOfType("classifier", "home", "gemma4")).toMatchObject({
		name: "Decision",
		api: "typesafe-system-one",
		contextWindow: 16000,
		cost: { input: 3, output: 0 },
	});
	const image = required(runtime.getModelOfType("image", "home", "gemma4"));
	expect(image).toMatchObject({ name: "Image", output: ["text", "image"], api: "openrouter-images" });
	expect((await runtime.getAuth(image))?.auth.headers).toMatchObject({ "X-Image": "environment-header" });
});

it("rejects a chat entry using an image API", async () => {
	const agentDir = await modelsFile(
		JSON.stringify({ providers: { home: { baseUrl: "https://home.test", models: [{ id: "bad", api: "pi-image" }] } } }),
	);
	const runtime = await ModelRuntime.create({ agentDir, authContext });
	expect(runtime.getModel("home", "bad")).toBeUndefined();
	expect(runtime.getError()).toContain("pi-image");
});

it("routes virtual chat alongside an image model with the same provider and id", async () => {
	const agentDir = await modelsFile(
		JSON.stringify({
			providers: {
				home: {
					baseUrl: "https://home.test",
					models: [
						{ id: "shared", type: "image", api: "openrouter-images" },
						{ id: "real", api: "openai-completions" },
					],
				},
			},
		}),
	);
	const runtime = await ModelRuntime.create({ agentDir, authContext });
	const real = required(runtime.getModel("home", "real"));
	runtime.registerVirtualModel({
		provider: "home",
		id: "shared",
		name: "Virtual",
		route: () => ({ model: real, thinkingLevel: "off" }),
	});
	expect(runtime.getModel("home", "shared")?.api).toBe("pi-virtual");
	expect(runtime.getModelOfType("image", "home", "shared")?.api).toBe("openrouter-images");
	expect(runtime.getAvailableSnapshot().some((model) => model.api === "pi-virtual" && model.id === "shared")).toBe(
		true,
	);
});

it("checks Radius issuer before using tokens and keeps Ultra and Clef discoverable without app credentials", async () => {
	vi.stubEnv("PI_RADIUS_GATEWAY", "https://current.test");
	vi.stubEnv("NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_ID", undefined);
	vi.stubEnv("NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_SECRET", undefined);
	try {
		const runtime = await ModelRuntime.create({ authContext });
		const credential = {
			type: "oauth" as const,
			access: "fixture",
			refresh: "fixture",
			expires: Date.now() + 1e6,
			gateway: "https://other.test",
		};
		const oauth = required(runtime.getProvider("radius")?.auth.oauth);
		await expect(oauth.toAuth(credential)).rejects.toThrow("Sign in to Radius again");
		await expect(oauth.refresh(credential, new AbortController().signal)).rejects.toThrow("Sign in to Radius again");
		expect(runtime.getModel("google-ai-ultra", "gemini-helium")?.api).toBe("google-interactions");
		expect(runtime.getModel("google", "gemini-helium")?.api).toBe("google-generative-ai");
		expect(runtime.getModelOfType("classifier", "cloudflare-workers-ai", "@cf/cloudflare/clef-2")?.api).toBe(
			"cloudflare-workers-ai-system-one",
		);
		const google = required(runtime.getProvider("google-ai-ultra")?.auth.oauth);
		await expect(google.toAuth(credential)).rejects.toThrow("NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_ID");
	} finally {
		vi.unstubAllEnvs();
	}
});
