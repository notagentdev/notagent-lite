import { readFile } from "node:fs/promises";
import { type ProviderCompat, ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import {
	type ModelCost,
	ModelCostSchema,
	type ModelInputLimits,
	ModelInputLimitsSchema,
	type ModelInputModality,
	ModelInputModalitySchema,
	type ModelPromptCache,
	ModelPromptCacheSchema,
	type ThinkingLevelMap,
	ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";

const text = Type.String({ minLength: 1 });
const headers = Type.Record(Type.String(), Type.String());
const compat = Type.Unsafe<ProviderCompat>(ProviderCompatSchema);
const sampling = Type.Record(Type.String(), Type.Unknown());
const samplingByLevel = Type.Object({
	off: Type.Optional(sampling),
	minimal: Type.Optional(sampling),
	low: Type.Optional(sampling),
	medium: Type.Optional(sampling),
	high: Type.Optional(sampling),
	xhigh: Type.Optional(sampling),
	max: Type.Optional(sampling),
});
const cost = Type.Unsafe<ModelCost>(ModelCostSchema);
const partialCost = Type.Partial(
	Type.Object({
		input: Type.Number({ minimum: 0 }),
		output: Type.Number({ minimum: 0 }),
		cacheRead: Type.Number({ minimum: 0 }),
		cacheWrite: Type.Number({ minimum: 0 }),
	}),
);
const modelFields = {
	name: Type.Optional(text),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: Type.Optional(Type.Unsafe<ThinkingLevelMap>(ThinkingLevelMapSchema)),
	input: Type.Optional(Type.Array(Type.Unsafe<ModelInputModality>(ModelInputModalitySchema))),
	inputLimits: Type.Optional(Type.Unsafe<ModelInputLimits>(ModelInputLimitsSchema)),
	promptCache: Type.Optional(Type.Unsafe<ModelPromptCache>(ModelPromptCacheSchema)),
	contextWindow: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	maxTokens: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	samplingParams: Type.Optional(sampling),
	samplingParamsByThinkingLevel: Type.Optional(samplingByLevel),
	headers: Type.Optional(headers),
	compat: Type.Optional(compat),
};
const model = Type.Object({
	...modelFields,
	id: text,
	api: Type.Optional(text),
	baseUrl: Type.Optional(text),
	cost: Type.Optional(cost),
});
const override = Type.Object({ ...modelFields, cost: Type.Optional(partialCost) });
const provider = Type.Object({
	name: Type.Optional(text),
	baseUrl: Type.Optional(text),
	apiKey: Type.Optional(text),
	api: Type.Optional(text),
	oauth: Type.Optional(Type.Literal("radius")),
	headers: Type.Optional(headers),
	compat: Type.Optional(compat),
	authHeader: Type.Optional(Type.Boolean()),
	models: Type.Optional(Type.Array(model)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), override)),
});
const providerSchema = Compile(provider);
const config = Compile(
	Type.Object({
		$schema: Type.Optional(Type.String()),
		providers: Type.Record(text, Type.Unknown()),
	}),
);

export type UserProvider = Static<typeof provider>;
export type ModelOverride = Static<typeof override>;
export interface ModelConfig {
	providers: Map<string, UserProvider>;
	deferred?: Map<string, unknown>;
	credentialEnvironment?: readonly string[];
	error?: string;
}

export function validateModelProvider(id: string, entry: unknown, hasBuiltin: boolean): UserProvider {
	if (!providerSchema.Check(entry)) {
		const errors = providerSchema.Errors(entry).map((error) => `${error.instancePath} ${error.message}`);
		throw new Error(`Provider "${id}": ${errors.join("; ")}`);
	}
	if (entry.oauth && !entry.baseUrl) throw new Error(`Provider "${id}" requires baseUrl for Radius OAuth`);
	for (const definition of entry.models ?? []) {
		if (hasBuiltin || entry.oauth) continue;
		if (!(definition.api ?? entry.api) || !(definition.baseUrl ?? entry.baseUrl)) {
			throw new Error(`Model "${id}/${definition.id}" requires api and baseUrl`);
		}
	}
	return entry;
}

export function providerCredentialEnvironment(
	provider: Pick<UserProvider, "apiKey" | "headers"> & {
		models?: readonly Pick<ModelOverride, "headers">[];
		modelOverrides?: Record<string, ModelOverride>;
	},
): string[] {
	const headers = [provider, ...(provider.models ?? []), ...Object.values(provider.modelOverrides ?? {})];
	const values = [provider.apiKey, ...headers.flatMap(({ headers }) => Object.values(headers ?? {}))];
	return values.flatMap((value) =>
		!value || value.startsWith("!")
			? []
			: [...value.matchAll(/\$([$!])|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)].flatMap(
					(match) => match[2] ?? match[3] ?? [],
				),
	);
}

export async function loadModelConfig(
	path: string | undefined,
	hasBuiltin: (id: string) => boolean,
	selectedProvider?: string,
): Promise<ModelConfig> {
	if (!path) return { providers: new Map() };
	try {
		const source = await readFile(path, "utf8");
		// Match strings before comments so URLs and escaped quotes retain their literal contents.
		const json = source
			.replace(/^\uFEFF/, "")
			.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
				token.startsWith("/") ? token.replace(/[^\r\n]/g, " ") : token,
			);
		const parsed: unknown = JSON.parse(json);
		if (!config.Check(parsed)) {
			const errors = config.Errors(parsed).map((error) => `${error.instancePath} ${error.message}`);
			throw new Error(errors.join("; "));
		}
		const providers = new Map<string, UserProvider>();
		const errors: string[] = [];
		const credentialEnvironment = new Set<string>();
		const deferred = selectedProvider === undefined ? undefined : new Map<string, unknown>();
		for (const [id, entry] of Object.entries(parsed.providers)) {
			if (providerSchema.Check(entry)) {
				for (const name of providerCredentialEnvironment(entry)) credentialEnvironment.add(name);
			}
			if (deferred && id.toLowerCase() !== selectedProvider) deferred.set(id, entry);
			else {
				try {
					providers.set(id, validateModelProvider(id, entry, hasBuiltin(id)));
				} catch (error) {
					errors.push(error instanceof Error ? error.message : String(error));
				}
			}
		}
		return {
			providers,
			deferred,
			credentialEnvironment: [...credentialEnvironment],
			...(errors.length ? { error: `Invalid models.json (${path}): ${errors.join("\n")}` } : {}),
		};
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { providers: new Map() };
		return {
			providers: new Map(),
			error: `Invalid models.json (${path}): ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
