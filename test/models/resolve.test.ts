import { fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	cycleModel,
	effectiveThinkingLevel,
	findExactModelReferenceMatch,
	getSupportedThinkingLevels,
	resolveCliModelFromModels,
	resolveModelScopeFromModels,
	scopePatterns,
	selectInitialModel,
} from "../../src/models/index.ts";

function model(provider: string, id: string, name = id) {
	return fauxProvider({ provider, models: [{ id, name, reasoning: true }] }).getModel();
}

describe("CLI model selection", () => {
	it("requires a model with an explicit provider and resolves case-insensitive exact matches", () => {
		const first = model("One", "Model");
		const second = model("two", "Model");
		expect(resolveCliModelFromModels({ cliProvider: "oNe" }, [first, second]).error).toContain("requires --model");
		expect(resolveCliModelFromModels({ cliProvider: "missing", cliModel: "model" }, [first, second]).error).toContain(
			"Unknown provider",
		);
		expect(resolveCliModelFromModels({ cliProvider: "oNe", cliModel: "mOdEl" }, [first, second]).model).toBe(first);
		expect(resolveCliModelFromModels({ cliModel: "TWO/model" }, [first, second]).model).toBe(second);
	});

	it("uses saved auth to break an exact tie only when there is no inline key", () => {
		const one = model("one", "same");
		const two = model("two", "same");
		const usable = (id: string) => id === "two";
		expect(resolveCliModelFromModels({ cliModel: "same" }, [one, two], usable).model).toBe(two);
		expect(resolveCliModelFromModels({ cliModel: "same" }, [one, two], () => true).error).toContain("ambiguous");
		expect(resolveCliModelFromModels({ cliModel: "same", inlineApiKey: true }, [one, two], usable).error).toContain(
			"ambiguous",
		);
	});

	it("uses the longest provider prefix and considers an authenticated raw ID containing slashes", () => {
		const short = model("host", "company/product");
		const long = model("host/company", "product");
		const raw = model("gateway", "host/company/product");
		const catalog = [short, long, raw];
		expect(resolveCliModelFromModels({ cliModel: raw.id }, catalog, () => true).model).toBe(long);
		expect(resolveCliModelFromModels({ cliModel: raw.id }, catalog, (id) => id === "gateway").model).toBe(raw);
		expect(
			resolveCliModelFromModels({ cliModel: raw.id, inlineApiKey: true }, catalog, (id) => id === "gateway").model,
		).toBe(long);
	});

	it("uses exact colon IDs before thinking suffixes and respects explicit thinking", () => {
		const base = model("one", "base");
		const literal = model("one", "base:high");
		expect(resolveCliModelFromModels({ cliModel: "base:high" }, [base, literal]).model).toBe(literal);
		expect(resolveCliModelFromModels({ cliModel: "one/base:low:high" }, [base])).toMatchObject({
			model: base,
			thinkingLevel: "high",
		});
		expect(resolveCliModelFromModels({ cliModel: "base:low", cliThinking: "max" }, [base])).toMatchObject({
			model: base,
			thinkingLevel: "max",
		});
		expect(resolveCliModelFromModels({ cliModel: "base:bad" }, [base]).error).toContain("Unknown model");
		expect(findExactModelReferenceMatch("base:low", [base])).toBeUndefined();
	});

	it("reports unknown IDs for a known provider with suggestions", () => {
		const base = model("one", "model-123");
		const result = resolveCliModelFromModels({ cliModel: "one/model-132" }, [base]);
		expect(result.model).toBeUndefined();
		expect(result.error).toContain('Unknown model "model-132" for provider "one"');
		expect(result.error).toContain("one/model-123");
		expect(
			resolveCliModelFromModels({ cliProvider: "empty", cliModel: "missing" }, [], undefined, ["empty"]).error,
		).toContain('for provider "empty"');
	});

	it("prefers auth and aliases then uses catalog order for fuzzy matches, asking about tied IDs", () => {
		const date = model("one", "choice-20250101");
		const ten = model("one", "choice-10");
		const nine = model("one", "choice-9");
		const twin = model("two", "choice-10", "Other name");
		expect(resolveCliModelFromModels({ cliModel: "choice" }, [date, ten, nine]).model).toBe(ten);
		expect(resolveCliModelFromModels({ cliModel: "choice" }, [date, nine, ten]).model).toBe(nine);
		expect(resolveCliModelFromModels({ cliModel: "choice" }, [ten, twin]).error).toContain("ambiguous");
		expect(resolveCliModelFromModels({ cliModel: "choice" }, [ten, twin], (id) => id === "two").model).toBe(twin);
		expect(resolveCliModelFromModels({ cliModel: "other name" }, [ten, twin]).model).toBe(twin);
	});
});

describe("model scopes and thinking", () => {
	it("applies CLI scope precedence, exact-before-glob, case-insensitive globs and first-entry levels", () => {
		const first = model("provider", "a");
		const second = model("provider", "a[1m]");
		const third = model("two", "a");
		expect(scopePatterns(undefined, ["configured"])).toEqual(["configured"]);
		expect(scopePatterns(" Provider/A*:high, a[1m]:low, ,missing ", ["configured"])).toEqual([
			"Provider/A*:high",
			"a[1m]:low",
			"missing",
		]);
		const scope = resolveModelScopeFromModels(
			["a[1m]:low", "Provider/A*:high", "a:bad", "missing"],
			[first, second, third],
		);
		expect(scope.scopedModels).toEqual([
			{ model: second, thinkingLevel: "low" },
			{ model: first, thinkingLevel: "high" },
			{ model: third },
		]);
		expect(scope.diagnostics.map(({ code }) => code)).toEqual(["invalid-thinking-level", "ambiguous", "no-match"]);
		expect(cycleModel(scope.scopedModels, third)).toEqual(scope.scopedModels[0]);
		expect(cycleModel(scope.scopedModels, second, -1)).toEqual(scope.scopedModels[2]);
		expect(cycleModel(scope.scopedModels, undefined, -1)).toEqual(scope.scopedModels[2]);
		expect(cycleModel([], first)).toBeUndefined();
	});

	it("prefers explicit selection, resumes a session, and reports fallback to a saved model", () => {
		const first = model("provider", "first");
		const second = model("provider", "second");
		const options = {
			defaultProvider: "provider",
			defaultModelId: "first",
			modelThinkingLevels: { "provider/second": "minimal" as const },
			session: { provider: "provider", modelId: "second", thinkingLevel: "high" as const },
		};
		expect(selectInitialModel(options, [first, second])).toMatchObject({ model: second, thinkingLevel: "high" });
		expect(
			selectInitialModel(
				{ ...options, explicit: { model: first, thinkingLevel: "minimal" }, explicitThinking: "low" },
				[],
			),
		).toMatchObject({ model: first, thinkingLevel: "low", fallbackMessage: undefined });
		expect(selectInitialModel(options, [first])).toMatchObject({
			model: first,
			thinkingLevel: "medium",
			fallbackMessage: expect.stringContaining("provider/second"),
		});
	});

	it("uses both provider and ID to distinguish a restored selection from a switch at startup", () => {
		const first = model("first", "shared");
		const second = model("second", "shared");
		const options = {
			modelThinkingLevels: { "first/shared": "low" as const, "second/shared": "minimal" as const },
			session: { provider: first.provider, modelId: first.id, thinkingLevel: "high" as const },
		};
		expect(selectInitialModel({ ...options, explicit: { model: first } }, []).thinkingLevel).toBe("high");
		expect(selectInitialModel({ ...options, explicit: { model: second } }, [first]).thinkingLevel).toBe("minimal");
	});

	it("uses the saved model in scope, otherwise the first scoped, preferred or first available model", () => {
		const saved = model("provider", "saved");
		const scoped = model("provider", "scoped");
		const preferred = model("anthropic", "claude-opus-5-6");
		const preferredLater = model("openai", "gpt-6.2-sol");
		const defaults = { defaultProvider: saved.provider, defaultModelId: saved.id };
		const available = [saved, scoped, preferredLater, preferred];
		expect(
			selectInitialModel({ ...defaults, scopedModels: [{ model: scoped }, { model: saved }] }, available).model,
		).toBe(saved);
		expect(
			selectInitialModel({ ...defaults, scopedModels: [{ model: scoped, thinkingLevel: "low" }] }, available),
		).toMatchObject({ model: scoped, thinkingLevel: "low" });
		expect(selectInitialModel({}, available).model).toBe(preferred);
		expect(selectInitialModel({}, [scoped, saved]).model).toBe(scoped);
		expect(selectInitialModel({}, [])).toMatchObject({ model: undefined, thinkingLevel: "off" });
	});

	it("defaults to medium, clamps up then down and respects each model's saved levels", () => {
		const reasoning = model("p", "reasoning");
		expect(effectiveThinkingLevel(reasoning)).toBe("medium");
		const constrained = { ...reasoning, thinkingLevelMap: { minimal: null, medium: null, high: null, xhigh: "extra" } };
		expect(getSupportedThinkingLevels(constrained)).toEqual(["off", "low", "xhigh"]);
		expect(effectiveThinkingLevel(constrained, { saved: { "p/reasoning": "medium" }, defaultLevel: "low" })).toBe(
			"xhigh",
		);
		expect(effectiveThinkingLevel(constrained, { explicit: "max" })).toBe("xhigh");
		expect(effectiveThinkingLevel(constrained, { explicit: "off" })).toBe("off");
		expect(effectiveThinkingLevel({ ...reasoning, reasoning: false }, { explicit: "high" })).toBe("off");
	});

	it("ignores forced off when a model gains reasoning support under the same ID", () => {
		const reasoning = model("p", "model");
		expect(
			effectiveThinkingLevel(reasoning, {
				session: { model: { ...reasoning, reasoning: false }, thinkingLevel: "off" },
			}),
		).toBe("medium");
	});
});

it("uses the provider's recommended model only when no explicit or saved selection applies", () => {
	const provider = fauxProvider({ provider: "radius", models: [{ id: "balanced" }, { id: "recommended" }] }).provider;
	const available = provider.getModels();
	const options = { modelRuntime: { getProvider: () => ({ ...provider, getDefaultModelId: () => "recommended" }) } };
	expect(selectInitialModel(options, available).model?.id).toBe("recommended");
	expect(
		selectInitialModel({ ...options, defaultProvider: "radius", defaultModelId: "balanced" }, available).model?.id,
	).toBe("balanced");
	expect(
		selectInitialModel({ ...options, session: { provider: "radius", modelId: "balanced" } }, available).model?.id,
	).toBe("balanced");
	expect(
		selectInitialModel(
			options,
			available.filter((m) => m.id === "balanced"),
		).model?.id,
	).toBe("balanced");
});
