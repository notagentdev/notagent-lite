import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError, responseFromRedirectUrl } from "@earendil-works/pi-mcp/oauth";
import { expect, it, vi } from "vitest";
import { secureFetch } from "../../src/mcp/network.ts";
import { completeBrowserSignIn, createMcpAuthProvider, McpOAuthCredentialStore } from "../../src/mcp/oauth.ts";
import { convertMcpResult } from "../../src/mcp/tools.ts";
import { png, pngWidth } from "../tools/image-fixture.ts";
import { tempMcpDir } from "./fixture.ts";

const url = "https://resource.invalid/mcp";
const issuer = "https://auth.invalid";
const metadata = new URL(`${issuer}/.well-known/oauth-authorization-server`);
const settings = async () => ({ clientId: "test-client", authServerMetadataUrl: metadata });
const metadataDocument = {
	issuer,
	authorization_endpoint: `${issuer}/authorize`,
	token_endpoint: `${issuer}/token`,
	response_types_supported: ["code"],
	token_endpoint_auth_methods_supported: ["none"],
};

it("commits OAuth state atomically, keeps unrelated servers and refuses to overwrite a newer grant", async () => {
	const agentDir = await tempMcpDir();
	const credentials = new McpOAuthCredentialStore(agentDir);
	const alpha = credentials.forServer("alpha", url);
	const beta = credentials.forServer("beta", url);
	const first = {
		serverUrl: url,
		tokens: { access_token: "first", refresh_token: "first-refresh", token_type: "Bearer" },
	};
	const second = { serverUrl: url, tokens: { access_token: "second", token_type: "Bearer" } };
	expect(await Promise.all([alpha.commit(undefined, first), beta.commit(undefined, second)])).toEqual([true, true]);
	const previous = await alpha.load();
	expect(await alpha.remove()).toBe(true);
	expect(await alpha.commit(previous, second)).toBe(false);
	expect(await beta.load()).toEqual(second);
	const path = join(agentDir, "mcp-auth.json");
	expect(await readFile(path, "utf8")).not.toContain("first-refresh");
	if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("shares a refresh, preserves the refresh token and reports permanent access denial without sending the expired access token", async () => {
	const credentials = new McpOAuthCredentialStore(await tempMcpDir());
	const store = credentials.forServer("alpha", url);
	await store.commit(undefined, {
		serverUrl: url,
		tokensExpireAt: 1,
		tokens: { access_token: "expired", refresh_token: "refresh-fixture", token_type: "Bearer" },
	});
	let requests = 0;
	let deny = false;
	const fetch: McpFetch = async (input, init) => {
		const endpoint = String(input);
		expect(init?.redirect).toBe("manual");
		expect(init?.signal).toBeInstanceOf(AbortSignal);
		if (endpoint === metadata.href) return Response.json(metadataDocument);
		expect(endpoint).toBe(`${issuer}/token`);
		expect(String(init?.body)).toContain("refresh_token=refresh-fixture");
		requests++;
		return deny
			? Response.json({ error: "access_denied" }, { status: 400 })
			: Response.json({ access_token: "replacement", expires_in: 3600, token_type: "Bearer" });
	};
	const auth = createMcpAuthProvider(
		{ url, store, settings, fetch, signal: AbortSignal.timeout(3000) },
		() => undefined,
	);
	expect(await Promise.all([auth.token(), auth.token(), auth.token()])).toEqual([
		"replacement",
		"replacement",
		"replacement",
	]);
	expect((await store.load())?.tokens?.refresh_token).toBe("refresh-fixture");
	expect(requests).toBe(1);
	deny = true;
	const state = await store.load();
	if (!state) throw new Error("Missing stored fixture grant");
	await store.commit(state, { ...state, tokensExpireAt: 1 });
	await expect(auth.token()).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
	await expect(auth.token()).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
	expect(requests).toBe(2);
});

it.each(["in the same moment", "after a login elsewhere"])(
	"uses the grant that another process renewed %s",
	async (when) => {
		const agentDir = await tempMcpDir();
		const store = new McpOAuthCredentialStore(agentDir).forServer("alpha", url);
		const expired = {
			serverUrl: url,
			tokensExpireAt: 1,
			tokens: { access_token: "expired", refresh_token: "used-once", token_type: "Bearer" },
		};
		await store.commit(undefined, expired);
		let spent = when === "after a login elsewhere";
		const fetch: McpFetch = async (input) => {
			if (String(input) === metadata.href) return Response.json(metadataDocument);
			if (String(input) !== `${issuer}/token`) return new Response(null, { status: 404 });
			if (when === "after a login elsewhere")
				await store.commit(expired, {
					serverUrl: url,
					tokens: { access_token: "renewed", refresh_token: "next", token_type: "Bearer" },
				});
			if (spent) return Response.json({ error: "invalid_grant" }, { status: 400 });
			spent = true;
			return Response.json({ access_token: "renewed", refresh_token: "next", expires_in: 3600, token_type: "Bearer" });
		};
		// Each process has its own store and its own provider.
		const process = () =>
			createMcpAuthProvider(
				{
					url,
					store: new McpOAuthCredentialStore(agentDir).forServer("alpha", url),
					settings,
					fetch,
					signal: AbortSignal.timeout(5000),
				},
				() => undefined,
			);
		const [one, two] = [process(), process()];
		expect(await Promise.all([one.token(), two.token()])).toEqual(["renewed", "renewed"]);
	},
);

it("uses PKCE and exchanges a pasted redirect from an explicit user login", async () => {
	const credentials = new McpOAuthCredentialStore(await tempMcpDir());
	const store = credentials.forServer("alpha", url);

	const fetch: McpFetch = async (input, init) => {
		if (String(input) === metadata.href) return Response.json(metadataDocument);
		expect(String(input)).toBe(`${issuer}/token`);
		const form = new URLSearchParams(String(init?.body));
		expect(form.get("code")).toBe("test-code");
		expect(form.get("code_verifier")?.length).toBeGreaterThan(30);
		return Response.json({ access_token: "signed-in", refresh_token: "refresh-fixture", token_type: "Bearer" });
	};
	await completeBrowserSignIn({
		url,
		store,
		settings: await settings(),
		fetch,
		signal: AbortSignal.timeout(3000),
		redirectUrl: "http://127.0.0.1:43210/callback",
		async receive(authorization) {
			const browserUrl = new URL(authorization.authorizationUrl);
			expect(browserUrl.searchParams.get("code_challenge_method")).toBe("S256");
			const next = new URL(authorization.redirectUrl);
			next.searchParams.set("code", "test-code");
			next.searchParams.set("state", authorization.state);
			return responseFromRedirectUrl(next.href, authorization);
		},
	});
	expect((await store.load())?.tokens?.access_token).toBe("signed-in");
});

it("blocks insecure OAuth endpoints and caps incoming OAuth body size", async () => {
	const transport = vi.fn<McpFetch>(async () => new Response("x".repeat(1024 * 1024 + 1)));
	const fetch = secureFetch(transport, AbortSignal.timeout(500), true);
	await expect(fetch("http://public.invalid/token")).rejects.toThrow("HTTPS");
	expect(transport).not.toHaveBeenCalled();
	await expect(fetch("https://auth.invalid/token")).rejects.toThrow("exceeds 1 MiB");
	expect(transport).toHaveBeenCalledWith(
		expect.any(URL),
		expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
	);
});

it("keeps structured and malformed blocks visible, limits text and preserves the repeated-call warning", async () => {
	const result = await convertMcpResult(
		"alpha",
		"fixture",
		{
			content: [
				{ type: "text", text: `first${"x".repeat(25_000)}last` },
				{ type: "resource_link", uri: "fixture://one", name: "One" },
			],
			structuredContent: ["structured"],
			_meta: { secret: "internal" },
			isError: true,
		},
		{
			repeated: true,
			readableResources: true,
			saveOutput: async () => "/fixture/output.txt",
		},
	);
	expect(result.isError).toBe(true);
	expect(result.content).toEqual([
		{ type: "text", text: expect.stringContaining("/fixture/output.txt") },
		{ type: "text", text: "The MCP tool may have run twice." },
	]);
	expect(result.structuredContent).toMatchObject({ structuredContent: ["structured"], warning: expect.any(String) });
	expect(result.structuredContent).not.toHaveProperty("_meta");
	const malformed = JSON.parse('{"content":[null,{"type":"other"},{"type":"text"}]}');
	expect((await convertMcpResult("alpha", "fixture", malformed, { saveOutput: vi.fn() })).content).toHaveLength(3);
});

it("gives the model only images that decode, with their real type and a size that providers accept", async () => {
	const saved: string[] = [];
	const image = async (data: Buffer | string, mimeType: string) => {
		const block = { type: "image" as const, data: typeof data === "string" ? data : data.toString("base64"), mimeType };
		const { content } = await convertMcpResult(
			"alpha",
			"shot",
			{ content: [block] },
			{ saveOutput: async (...[, extension]) => `/fixture/${saved.push(extension)}` },
		);
		return content;
	};
	const picture = png(4, 4);
	expect(await image(picture, "image/jpg")).toEqual([
		{ type: "image", data: picture.toString("base64"), mimeType: "image/png" },
	]);
	expect(saved).toEqual([]);
	for (const broken of [picture.subarray(0, 40), Buffer.from("no picture"), ""])
		expect(await image(broken, "image/png")).toEqual([
			{ type: "text", text: expect.stringMatching(/not a readable image.*\/fixture\/\d/) },
		]);
	const [large, hint] = await image(png(4000, 100), "image/png");
	if (large?.type !== "image") throw new Error("Expected an image");
	expect(pngWidth(large.data)).toBe(2000);
	expect(hint).toMatchObject({ type: "text", text: expect.stringContaining("original 4000x100") });
});

it("buffers OAuth bodies with the received response headers", async () => {
	const request = secureFetch(
		async () =>
			new Response('{"token":"fixture"}', {
				headers: { "content-type": "application/json", "dpop-nonce": "nonce-fixture" },
			}),
		undefined,
		true,
	);
	const response = await request("https://auth.invalid/token", {
		method: "POST",
		headers: { authorization: "Basic dummy-fixture", "content-type": "application/x-www-form-urlencoded" },
	});
	expect(response.headers.get("content-type")).toBe("application/json");
	expect(response.headers.get("dpop-nonce")).toBe("nonce-fixture");
	expect(response.headers.has("authorization")).toBe(false);
	expect(await response.json()).toEqual({ token: "fixture" });
});
