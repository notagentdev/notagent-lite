import { expect, it } from "vitest";
import { builtinProviderFactories } from "../../src/models/builtins.ts";
import { gptMajorVersion } from "../../src/models/catalog.ts";
import { defaultModelPerProvider } from "../../src/models/index.ts";
import legacyCatalog from "../../src/models/legacy-catalog.ts";

const provider = (id: string) => {
	const factory = builtinProviderFactories[id];
	if (!factory) throw new Error(`Missing provider ${id}`);
	return factory();
};

it("reads the GPT major version of model ids in every provider's spelling", () => {
	expect(
		[
			"gpt-4o",
			"gpt-4.1-mini",
			"gpt-5",
			"gpt-5.4-image-2",
			"openai/gpt-5.2:batch",
			"us.openai.gpt-5.6-luna",
			"gpt-6.3-astra",
			"gpt-oss-120b",
			"gpt-image-2.6-flare",
			"~openai/gpt-sol-latest",
		].map(gptMajorVersion),
	).toEqual([4, 4, 5, 5, 5, 5, 6, undefined, undefined, undefined]);
});

it("leaves GPT models before GPT-6 out of every built-in provider and keeps the others", () => {
	for (const [id, factory] of Object.entries(builtinProviderFactories)) {
		const models = factory().getAllModels?.() ?? factory().getModels();
		const retired = models.filter((model) => (gptMajorVersion(model.id) ?? 6) < 6).map((model) => model.id);
		expect(retired, id).toEqual([]);
	}
	const openai =
		provider("openai")
			.getAllModels?.()
			.map(({ id }) => id) ?? [];
	expect(openai).toEqual(expect.arrayContaining(["gpt-6.2-astra", "gpt-6-luna", "o3"]));
	expect(
		provider("groq")
			.getModels()
			.map(({ id }) => id),
	).toContain("openai/gpt-oss-120b");
});

it("keeps GPT-6.3 Astra on both OpenAI providers and includes Azure", () => {
	for (const id of ["openai", "openai-codex"]) {
		const models = provider(id).getModels();
		const astra = models.find((model) => model.id === "gpt-6.3-astra");
		const previous = models.find((model) => model.id === "gpt-6.2-astra");
		expect(astra, id).toEqual({ ...previous, id: "gpt-6.3-astra", name: "GPT-6.3 Astra" });
		expect(astra).toMatchObject({ contextWindow: 272_000, maxTokens: 128_000, cost: { input: 8, output: 40 } });
		expect(models.filter((model) => model.id === "gpt-6.3-astra")).toHaveLength(1);
	}
	expect(
		provider("azure")
			.getModels()
			.some(({ id }) => id === "gpt-6.3-astra"),
	).toBe(true);
});

it("keeps Claude 5.6 on all supported providers with native strict tool capabilities", () => {
	const spellings: Record<string, [string, string][]> = {
		"amazon-bedrock": [
			["global.anthropic.claude-opus-5-6", "global.anthropic.claude-opus-5-5"],
			["us.anthropic.claude-sonnet-5-6", "us.anthropic.claude-sonnet-5-5"],
		],
		anthropic: [
			["claude-opus-5-6", "claude-opus-5-5"],
			["claude-sonnet-5-6", "claude-sonnet-5-5"],
		],
		"cloudflare-ai-gateway": [["claude-opus-5-6", "claude-opus-5-5"]],
		"github-copilot": [["claude-sonnet-5.6", "claude-sonnet-5.5"]],
		opencode: [["claude-opus-5-6", "claude-opus-5-5"]],
		openrouter: [["anthropic/claude-opus-5.6", "anthropic/claude-opus-5.5"]],
		"vercel-ai-gateway": [["anthropic/claude-sonnet-5.6", "anthropic/claude-sonnet-5.5"]],
	};
	for (const [id, pairs] of Object.entries(spellings)) {
		const models = provider(id).getModels();

		for (const [added, from] of pairs) {
			const previous = models.find((model) => model.id === from);
			expect(previous, from).toBeDefined();
			const matches = models.filter((model) => model.id === added);
			expect(matches, added).toHaveLength(1);
			expect(matches[0], added).toMatchObject({
				contextWindow: previous?.contextWindow,
				maxTokens: previous?.maxTokens,
			});
			if (id === "anthropic") expect(matches[0]?.compat).toMatchObject({ supportsStrictTools: true });
			if (id === "amazon-bedrock") expect(matches[0]?.compat).toMatchObject({ supportsStrictMode: true });
		}
	}
	const anthropic = provider("anthropic").getModels();
	expect(anthropic.find(({ id }) => id === "claude-opus-5-6")).toMatchObject({
		name: "Claude Opus 5.6",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		thinkingLevelMap: { off: null, low: "low", max: "max" },
	});
	expect(anthropic.find(({ id }) => id === "claude-sonnet-5-6")).toMatchObject({
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	});
});

it("retains all 81 formerly listed identities without duplicating live entries", () => {
	expect(Object.values(legacyCatalog).flat()).toHaveLength(81);
	for (const [id, entries] of Object.entries(legacyCatalog)) {
		const source = provider(id);
		const models = source.getAllModels?.() ?? source.getModels();
		for (const entry of entries) {
			expect(
				models.filter((m) => m.id === entry.id && m.type === entry.type),
				`${id}/${entry.id}`,
			).toHaveLength(1);
		}
	}
});

it("resolves every configured provider default in its offline chat catalog", () => {
	for (const [name, id] of Object.entries(defaultModelPerProvider)) {
		expect(
			provider(name)
				.getModels()
				.some((model) => model.id === id),
			`${name}/${id}`,
		).toBe(true);
	}
});
