import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import { minimatch } from "minimatch";
import { VIRTUAL_MODEL_API } from "./stream.ts";
import { effectiveThinkingLevel, isThinkingLevel } from "./thinking.ts";
import type {
	InitialModelResult,
	ModelReferenceRequest,
	ModelReferenceResult,
	ModelRuntime,
	ModelScopeDiagnostic,
	ResolveCliModelResult,
	ResolveModelScopeResult,
	ScopedModel,
} from "./types.ts";

type ResolvedOrAmbiguous = Exclude<ModelReferenceResult, { status: "not-found" }>;
type ChatModel = Model<Api>;

export const defaultModelPerProvider: Readonly<Record<string, string>> = {
	"amazon-bedrock": "us.anthropic.claude-opus-5-6",
	"ant-ling": "Ling-3.1-flash",
	anthropic: "claude-opus-5-6",
	openai: "gpt-6.2-sol",
	azure: "gpt-6.2-sol",
	"openai-codex": "gpt-6.2-sol",
	radius: "deepseek-v4.1-flash",
	nvidia: "nvidia/nemotron-3.5-super-vl-120b-a12b",
	deepseek: "deepseek-v4-pro",
	google: "gemini-4-argon",
	"google-ai-ultra": "gemini-helium",
	"google-vertex": "gemini-4-argon",
	"github-copilot": "gpt-6.1-sol",
	openrouter: "moonshotai/kimi-k2.7-code",
	"vercel-ai-gateway": "zai/glm-5.3",
	xai: "grok-4.7",
	groq: "openai/gpt-oss-120b",
	cerebras: "gpt-oss-120b",
	zai: "glm-5.3",
	"zai-coding-cn": "glm-5.3",
	mistral: "mistral-medium-latest",
	minimax: "MiniMax-M3",
	"minimax-cn": "MiniMax-M3",
	moonshotai: "kimi-k2.7-code",
	"moonshotai-cn": "kimi-k2.7-code",
	huggingface: "moonshotai/Kimi-K2.7-Code",
	fireworks: "accounts/fireworks/models/kimi-k3",
	together: "moonshotai/Kimi-K3",
	baseten: "zai-org/GLM-5.3",
	opencode: "kimi-k3.1-pro",
	"opencode-go": "kimi-k3.1-pro",
	"kimi-coding": "kimi-for-coding",
	meta: "muse-spark-1.3",
	"cloudflare-workers-ai": "@cf/zai-org/glm-5.3",
	"cloudflare-ai-gateway": "workers-ai/@cf/zai-org/glm-5.3",
	"qwen-token-plan": "qwen3.8-max",
	"qwen-token-plan-cn": "qwen3.8-max",
	"qwen-token-plan-individual": "qwen3.8-max",
	"qwen-token-plan-individual-cn": "qwen3.8-max",
	xiaomi: "mimo-v2.6-pro",
	"xiaomi-token-plan-cn": "mimo-v2.6-pro",
	"xiaomi-token-plan-ams": "mimo-v2.6-pro",
	"xiaomi-token-plan-sgp": "mimo-v2.6-pro",
};

function splitThinkingSuffix(text: string): { base: string; thinkingLevel: ThinkingLevel } | undefined {
	const colon = text.lastIndexOf(":");
	const suffix = text.slice(colon + 1);
	if (colon >= 0 && isThinkingLevel(suffix)) return { base: text.slice(0, colon), thinkingLevel: suffix };
}

function qualifiedProvider(text: string, providers: Iterable<string>): string | undefined {
	const lower = text.toLowerCase();
	let longest: string | undefined;
	for (const provider of providers) {
		if ((!longest || provider.length > longest.length) && lower.startsWith(`${provider.toLowerCase()}/`))
			longest = provider;
	}
	return longest;
}

function fuzzyMatches(query: string, models: readonly ChatModel[]): ChatModel[] {
	return models.filter((model) => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query));
}

function preferredMatch(models: readonly ChatModel[]): ChatModel | undefined {
	return models.find((model) => !/-\d{8}$/.test(model.id)) ?? models[0];
}

function selectExact(
	raw: ChatModel[],
	named: ChatModel | undefined,
	usable: (id: string) => boolean,
): ResolvedOrAmbiguous | undefined {
	const others = raw.filter((model) => model !== named);
	const first = named ?? others[0];
	if (!first) return undefined;
	const candidates = named ? [named, ...others] : others;
	if (candidates.length === 1 || (named && usable(named.provider))) return { status: "resolved", model: first };
	const usableOthers = others.filter((model) => usable(model.provider));
	const sole = usableOthers[0];
	if (usableOthers.length === 1 && sole) return { status: "resolved", model: sole };
	if (usableOthers.length === 0 && named) return { status: "resolved", model: named };
	return { status: "ambiguous", candidates, usableCount: usableOthers.length };
}

function selectFuzzy(matches: ChatModel[], usable: (id: string) => boolean): ResolvedOrAmbiguous | undefined {
	const providers = new Set(matches.map((model) => model.provider));
	const authenticated = providers.size > 1 ? matches.filter((model) => usable(model.provider)) : [];
	const candidates = authenticated.length ? authenticated : matches;
	const first = preferredMatch(candidates);
	if (!first) return undefined;
	const tied = candidates.filter((model) => model.id.toLowerCase() === first.id.toLowerCase());
	return new Set(tied.map((model) => model.provider)).size > 1
		? { status: "ambiguous", candidates: tied, usableCount: authenticated.length ? tied.length : 0 }
		: { status: "resolved", model: first };
}

export function resolveModelReference(
	request: ModelReferenceRequest,
	models: readonly ChatModel[],
	usable: (provider: string) => boolean,
): ModelReferenceResult {
	const constraint = request.provider?.toLowerCase();
	const pool = constraint ? models.filter((model) => model.provider.toLowerCase() === constraint) : models;
	const providers = new Set(pool.map((model) => model.provider));
	const text = request.text.trim();
	const match = (query: string): ResolvedOrAmbiguous | undefined => {
		if (!query) return undefined;
		const provider = qualifiedProvider(query, providers);
		const lower = query.toLowerCase();
		const id = provider ? lower.slice(provider.length + 1).trim() : lower;
		const local = provider ? pool.filter((model) => model.provider === provider) : [];
		const raw = pool.filter((model) => model.id.toLowerCase() === lower);
		const named =
			local.find((model) => model.id.toLowerCase() === id) ?? raw.find((model) => model.provider === provider);
		const exact = selectExact(raw, named, usable);
		if (exact && (named || !provider || !request.fuzzy || query.includes(":"))) return exact;

		const thinking = request.thinkingSuffix === "none" ? undefined : splitThinkingSuffix(query);
		if (thinking) {
			const result = match(thinking.base);
			if (result) return { ...result, thinkingLevel: result.warning ? undefined : thinking.thinkingLevel };
		} else if (request.fuzzy && id) {
			const fuzzy = provider
				? selectExact(raw, preferredMatch(fuzzyMatches(id, local)), usable)
				: selectFuzzy(fuzzyMatches(id, pool), usable);
			if (fuzzy) return fuzzy;
		}

		if (exact) return exact;
		const colon = query.lastIndexOf(":");
		if (request.thinkingSuffix !== "lenient" || colon < 0 || thinking) return undefined;
		const result = match(query.slice(0, colon));
		return (
			result && {
				...result,
				thinkingLevel: undefined,
				warning: `Invalid thinking level "${query.slice(colon + 1)}" in pattern "${query}". Using default instead.`,
			}
		);
	};
	const result = match(text);
	if (result) return result;

	const prefix = qualifiedProvider(text, providers);
	const provider = prefix ?? pool.find((model) => model.provider.toLowerCase() === constraint)?.provider;
	const [first, ...rest] = pool.filter((model) => model.provider === provider);
	if (!first) return { status: "not-found" };
	const modelText = prefix ? text.slice(prefix.length + 1).trim() : text;
	const thinking = request.thinkingSuffix === "none" ? undefined : splitThinkingSuffix(modelText);
	return {
		status: "not-found",
		target: {
			provider: first.provider,
			providerModels: [first, ...rest],
			modelText,
			modelId: thinking?.base ?? modelText,
			thinkingLevel: thinking?.thinkingLevel,
		},
	};
}

export function findExactModelReferenceMatch(reference: string, models: readonly ChatModel[]): ChatModel | undefined {
	const result = resolveModelReference({ text: reference, thinkingSuffix: "none", fuzzy: false }, models, () => true);
	return result.status === "resolved" ? result.model : undefined;
}

export function resolveModelScopeFromModels(
	patterns: readonly string[],
	models: readonly ChatModel[],
): ResolveModelScopeResult {
	const scopedModels: ScopedModel[] = [];
	const diagnostics: ModelScopeDiagnostic[] = [];
	const seen = new Map<string, Set<string>>();
	const warn = (pattern: string, code: ModelScopeDiagnostic["code"], message: string) => {
		diagnostics.push({ type: "warning", code, message, pattern });
	};
	for (const entry of patterns) {
		const pattern = entry.trim();
		if (!pattern) continue;
		const glob = /[*?[]/.test(pattern);
		const reference = resolveModelReference(
			{ text: pattern, thinkingSuffix: glob ? "strict" : "lenient", fuzzy: !glob },
			models,
			() => true,
		);
		let matches: readonly ChatModel[] = [];
		let thinkingLevel: ThinkingLevel | undefined;
		if (reference.status !== "not-found") {
			thinkingLevel = reference.thinkingLevel;
			matches = reference.status === "resolved" ? [reference.model] : reference.candidates;
			if (reference.warning) warn(pattern, "invalid-thinking-level", reference.warning);
			if (reference.status === "ambiguous") {
				const providers = [...new Set(matches.map((model) => model.provider))].join(", ");
				warn(
					pattern,
					"ambiguous",
					`Pattern "${pattern}" matches several providers: ${providers}. Use provider/id to choose one.`,
				);
			}
		} else if (glob) {
			const suffix = splitThinkingSuffix(pattern);
			const query = suffix?.base ?? pattern;
			thinkingLevel = suffix?.thinkingLevel;
			matches = models.filter(
				(model) =>
					minimatch(`${model.provider}/${model.id}`, query, { nocase: true }) ||
					minimatch(model.id, query, { nocase: true }),
			);
		}
		if (matches.length === 0) warn(pattern, "no-match", `No models match pattern "${pattern}"`);
		for (const model of matches) {
			const ids = seen.get(model.provider) ?? new Set<string>();
			if (ids.has(model.id)) continue;
			ids.add(model.id);
			seen.set(model.provider, ids);
			scopedModels.push({ model, thinkingLevel });
		}
	}
	return { scopedModels, diagnostics };
}

interface CliSelection {
	cliProvider?: string;
	cliModel?: string;
	cliThinking?: ThinkingLevel;
	inlineApiKey?: boolean;
}

function cliResult(error?: string): ResolveCliModelResult {
	return { model: undefined, warning: undefined, error, thinkingLevel: undefined };
}

/** Resolve against an ordered catalog. Auth can break a tie unless the request carries its own key. */
export function resolveCliModelFromModels(
	options: CliSelection,
	models: readonly ChatModel[],
	usable: (id: string) => boolean = () => false,
	providers: readonly string[] = models.map((model) => model.provider),
): ResolveCliModelResult {
	const { cliProvider, cliModel, cliThinking, inlineApiKey } = options;
	if (!cliModel) return cliResult(cliProvider ? "--provider requires --model." : undefined);
	const provider = cliProvider
		? providers.find((id) => id.toLowerCase() === cliProvider.trim().toLowerCase())
		: undefined;
	if (cliProvider && !provider)
		return cliResult(`Unknown provider "${cliProvider}". Use --list-models to see available providers.`);
	const result = resolveModelReference(
		{ text: cliModel, provider, fuzzy: true, thinkingSuffix: "strict" },
		models,
		inlineApiKey ? () => false : usable,
	);
	if (result.status === "resolved") {
		return {
			model: result.model,
			thinkingLevel: cliThinking ?? result.thinkingLevel,
			error: undefined,
			warning: result.warning,
		};
	}
	if (result.status === "ambiguous") {
		const candidates = result.candidates.map((model) => `${model.provider}/${model.id}`).join(", ");
		return cliResult(`Model "${cliModel}" is ambiguous. Use --provider or provider/id to choose from ${candidates}.`);
	}
	const target = result.target;
	const qualified = qualifiedProvider(cliModel.trim(), providers);
	const named = target?.provider ?? provider ?? qualified;
	const suggestions = (target?.providerModels ?? models.filter((model) => !named || model.provider === named))
		.slice(0, 8)
		.map((model) => `${model.provider}/${model.id}`);
	const detail = suggestions.length
		? ` Available matches include ${suggestions.join(", ")}.`
		: " Use --list-models to see available models.";
	return cliResult(
		`Unknown model "${target?.modelId ?? cliModel}"${named ? ` for provider "${named}"` : ""}.${detail}`,
	);
}

type SelectionRuntime = Pick<ModelRuntime, "getProviders" | "getModels" | "checkAuth"> & {
	getProviderIds?(): readonly string[];
};

export function resolveCliModel(
	options: CliSelection & { modelRuntime: SelectionRuntime },
): Promise<ResolveCliModelResult> {
	return resolveFromRuntime(options, options.modelRuntime);
}

async function resolveFromRuntime(options: CliSelection, runtime: SelectionRuntime): Promise<ResolveCliModelResult> {
	const providers = runtime.getProviderIds?.() ?? runtime.getProviders().map((provider) => provider.id);
	if (!options.cliModel) return resolveCliModelFromModels(options, [], undefined, providers);
	if (options.cliProvider) {
		const provider = providers.find((id) => id.toLowerCase() === options.cliProvider?.trim().toLowerCase());
		return resolveCliModelFromModels(options, provider ? runtime.getModels(provider) : [], undefined, providers);
	}
	const text = options.cliModel.trim();
	const qualified = qualifiedProvider(text, providers);
	if (qualified) {
		const candidate = resolveModelReference(
			{ text, fuzzy: false, thinkingSuffix: "strict" },
			runtime.getModels(qualified),
			() => false,
		);
		if (
			candidate.status === "resolved" &&
			(candidate.model.api === VIRTUAL_MODEL_API || options.inlineApiKey || (await runtime.checkAuth(qualified)))
		) {
			return {
				model: candidate.model,
				thinkingLevel: options.cliThinking ?? candidate.thinkingLevel,
				warning: candidate.warning,
				error: undefined,
			};
		}
	}
	const catalog = runtime.getModels();
	if (options.inlineApiKey) return resolveCliModelFromModels(options, catalog, undefined, providers);
	const candidates = new Set<string>();
	// Collect only the providers whose auth could affect this resolution.
	resolveModelReference({ text, fuzzy: true, thinkingSuffix: "strict" }, catalog, (id) => {
		candidates.add(id);
		return false;
	});
	const checks = await Promise.all([...candidates].map(async (id) => [id, !!(await runtime.checkAuth(id))] as const));
	const usable = new Map(checks);
	return resolveCliModelFromModels(options, catalog, (id) => usable.get(id) === true, providers);
}

export function scopePatterns(cliModels: string | undefined, enabledModels: readonly string[] = []): readonly string[] {
	return cliModels === undefined
		? enabledModels
		: cliModels
				.split(",")
				.map((pattern) => pattern.trim())
				.filter(Boolean);
}

export async function resolveModelScopeWithDiagnostics(
	patterns: readonly string[],
	runtime: Pick<ModelRuntime, "getAvailable">,
): Promise<ResolveModelScopeResult> {
	return resolveModelScopeFromModels(patterns, patterns.length ? await runtime.getAvailable() : []);
}

export function cycleModel(
	scope: readonly ScopedModel[],
	current: ChatModel | undefined,
	direction: 1 | -1 = 1,
): ScopedModel | undefined {
	const index = current ? scope.findIndex(({ model }) => modelsAreEqual(current, model)) : -1;
	if (index < 0) return direction === 1 ? scope[0] : scope.at(-1);
	return scope[(index + direction + scope.length) % scope.length];
}

export function recommendedModel(
	runtime: Partial<Pick<ModelRuntime, "getProvider">>,
	provider: string,
): string | undefined {
	try {
		return runtime.getProvider?.(provider)?.getDefaultModelId?.();
	} catch {
		return undefined;
	}
}
interface InitialSelection {
	modelRuntime?: Partial<Pick<ModelRuntime, "getProvider">>;
	explicit?: ScopedModel;
	explicitThinking?: ThinkingLevel;
	session?: { provider: string; modelId: string; reasoning?: boolean; thinkingLevel?: ThinkingLevel };
	scopedModels?: readonly ScopedModel[];
	defaultProvider?: string;
	defaultModelId?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Readonly<Record<string, ThinkingLevel>>;
}

export function selectInitialModel(options: InitialSelection, available: readonly ChatModel[]): InitialModelResult {
	const scope = options.scopedModels ?? [];
	const previous = options.session;
	const saved = available.find(
		(model) => model.provider === options.defaultProvider && model.id === options.defaultModelId,
	);
	const session =
		previous && available.find((model) => model.provider === previous.provider && model.id === previous.modelId);
	const scoped = options.session
		? undefined
		: (scope.find(({ model }) => saved && modelsAreEqual(model, saved)) ?? scope[0]);
	const selected = options.explicit ?? (session ? { model: session } : scoped);
	const preferred = () => {
		const providers = new Set(available.map((m) => m.provider));
		for (const provider of new Set([...Object.keys(defaultModelPerProvider), ...providers])) {
			if (!providers.has(provider)) continue;
			const recommendation = options.modelRuntime && recommendedModel(options.modelRuntime, provider);
			const suggested = recommendation && available.find((m) => m.provider === provider && m.id === recommendation);
			if (suggested) return suggested;
			const id = defaultModelPerProvider[provider];
			const model = available.find((candidate) => candidate.provider === provider && candidate.id === id);
			if (model) return model;
		}
		return available[0];
	};
	const model = selected?.model ?? saved ?? preferred();
	return {
		model,
		thinkingLevel: effectiveThinkingLevel(model, {
			explicit: options.explicitThinking ?? selected?.thinkingLevel,
			session: previous && {
				model: {
					provider: previous.provider,
					id: previous.modelId,
					reasoning: session?.reasoning ?? previous.reasoning,
				},
				thinkingLevel: previous.thinkingLevel,
			},
			saved: options.modelThinkingLevels,
			defaultLevel: options.defaultThinkingLevel,
		}),
		fallbackMessage:
			!options.explicit && options.session && !session
				? `Could not restore model "${options.session.provider}/${options.session.modelId}".`
				: undefined,
	};
}

export async function findInitialModel(
	options: InitialSelection & {
		modelRuntime: Pick<ModelRuntime, "getAvailable"> & Partial<Pick<ModelRuntime, "getProvider">>;
	},
): Promise<InitialModelResult> {
	return selectInitialModel(options, options.explicit ? [] : await options.modelRuntime.getAvailable());
}
