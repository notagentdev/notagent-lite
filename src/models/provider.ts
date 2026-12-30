import {
	type AnyModel,
	type Api,
	type ApiKeyAuth,
	type AuthContext,
	isModelType,
	type Model,
	type ModelAuth,
	type OAuthCredentials,
	type Provider,
	type ProviderHeaders,
	type ProviderStreams,
	type SamplingParamsByThinkingLevel,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { radiusProvider } from "@earendil-works/pi-ai/providers/all";
import type { ConfigValueResolver } from "../config/index.ts";
import type { ModelOverride, UserProvider } from "./config.ts";
import { adaptExtensionOAuth } from "./login.ts";
import { isThinkingLevel, THINKING_LEVELS } from "./thinking.ts";
import { transportFactories } from "./transports.ts";
import type { ProviderConfigInput, ProviderModelConfig } from "./types.ts";

export class InvalidUserModel extends Error {}

export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
type ModelAuthContext = AuthContext & { overrides?: Record<string, string> };

export function resolveHeaders(
	headers: Record<string, string>,
	ctx: ModelAuthContext,
	resolver: ConfigValueResolver,
	signal?: AbortSignal,
): Promise<Record<string, string>>;
export function resolveHeaders(
	headers: ProviderHeaders,
	ctx: ModelAuthContext,
	resolver: ConfigValueResolver,
	signal?: AbortSignal,
): Promise<ProviderHeaders>;
export async function resolveHeaders(
	headers: ProviderHeaders,
	ctx: ModelAuthContext,
	resolver: ConfigValueResolver,
	signal?: AbortSignal,
): Promise<ProviderHeaders> {
	return Object.fromEntries(
		await Promise.all(
			Object.entries(headers).map(async ([name, raw]) => {
				const value = raw === null ? null : await resolver.resolve(raw, signal, ctx.overrides, (name) => ctx.env(name));
				if (value === undefined) throw new Error(`Could not resolve configured header "${name}"`);
				return [name, value];
			}),
		),
	);
}

export function withEnvironment(ctx: AuthContext, env?: Record<string, string>): ModelAuthContext {
	return env
		? {
				env: async (name) => (Object.hasOwn(env, name) ? env[name] : ctx.env(name)),
				overrides: env,
				fileExists: (path) => ctx.fileExists(path),
			}
		: ctx;
}

function mergeCompat(base: Model<Api>["compat"], override: Model<Api>["compat"]): Model<Api>["compat"] {
	if (!override) return base;
	const result = { ...base, ...override };
	for (const key of ["openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs"] as const) {
		const previous = base && Object.getOwnPropertyDescriptor(base, key)?.value;
		const next = Object.getOwnPropertyDescriptor(override, key)?.value;
		if (typeof previous === "object" && previous && typeof next === "object" && next) {
			Object.assign(result, { [key]: { ...previous, ...next } });
		}
	}
	return result;
}

function mergeInputLimits(model: AnyModel, override: Pick<ModelOverride, "inputLimits">) {
	const baseImages = model.inputLimits?.images;
	const images = override.inputLimits?.images;
	return model.inputLimits || override.inputLimits
		? {
				...model.inputLimits,
				...override.inputLimits,
				images:
					baseImages || images
						? {
								...baseImages,
								...images,
								resize: baseImages?.resize || images?.resize ? { ...baseImages?.resize, ...images?.resize } : undefined,
							}
						: undefined,
			}
		: undefined;
}
function withOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const sampling: SamplingParamsByThinkingLevel = {};
	for (const level of THINKING_LEVELS) {
		const base = model.samplingParamsByThinkingLevel?.[level];
		const overrides = override.samplingParamsByThinkingLevel?.[level];
		if (base || overrides) sampling[level] = { ...base, ...overrides };
	}
	return {
		...model,
		...override,
		id: model.id,
		type: model.type,
		api: model.api,
		provider: model.provider,
		baseUrl: model.baseUrl,
		cost: { ...model.cost, ...override.cost },
		compat: mergeCompat(model.compat, override.compat),
		headers: mergeHeaders(model.headers, override.headers),
		thinkingLevelMap: { ...model.thinkingLevelMap, ...override.thinkingLevelMap },
		inputLimits: mergeInputLimits(model, override),
		promptCache:
			model.promptCache || override.promptCache ? { ...model.promptCache, ...override.promptCache } : undefined,
		samplingParams: { ...model.samplingParams, ...override.samplingParams },
		samplingParamsByThinkingLevel: sampling,
	};
}

export function mergeHeaders<T extends string | null>(
	...sources: (Record<string, T> | undefined)[]
): Record<string, T> {
	const entries = new Map<string, [string, T]>();
	for (const source of sources) {
		for (const [name, value] of Object.entries(source ?? {})) entries.set(name.toLowerCase(), [name, value]);
	}
	return Object.fromEntries(entries.values());
}

function transportFor(
	provider: string,
	definition: { id: string; api?: string; baseUrl?: string },
	defaultApi: string | undefined,
	defaultUrl: string | undefined,
	models: readonly AnyModel[],
): { api: string; baseUrl: string } {
	const existing =
		models.find((model) => model.id === definition.id) ??
		models.find((model) => model.api === (definition.api ?? defaultApi)) ??
		models[0];
	const api = definition.api ?? defaultApi ?? existing?.api;
	const baseUrl = definition.baseUrl ?? defaultUrl ?? existing?.baseUrl;
	if (!api || !baseUrl) throw new Error(`Model "${provider}/${definition.id}" requires api and baseUrl`);
	return { api, baseUrl };
}

function userModelTransport(...args: Parameters<typeof transportFor>): ReturnType<typeof transportFor> {
	try {
		return transportFor(...args);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		throw new InvalidUserModel(error.message, { cause: error });
	}
}

function fromExtension(
	provider: string,
	config: ProviderConfigInput,
	definition: ProviderModelConfig,
	models: readonly AnyModel[],
	baseUrl?: string,
): AnyModel {
	const type = definition.type ?? "chat";
	const transport = transportFor(
		provider,
		definition,
		type === "chat" ? config.api : undefined,
		config.baseUrl ?? baseUrl,
		models.filter((model) => isModelType(model, type)),
	);
	return { ...definition, ...transport, provider };
}

const modelKey = (model: { id: string; type?: string }) => `${model.type ?? "chat"}:${model.id}`;
const classifierApis = new Set([
	"typesafe-system-one",
	"cloudflare-workers-ai-system-one",
	"openai-decisions",
	"llama-cpp-classify",
	"pi-decision",
]);
const imageApis = new Set(["openrouter-images", "openrouter-chat-images", "pi-image"]);
function checkApi(api: string, type: string) {
	const expected = classifierApis.has(api)
		? "classifier"
		: imageApis.has(api)
			? "image"
			: Object.hasOwn(transportFactories, api)
				? "chat"
				: undefined;
	if (expected && expected !== type)
		throw new InvalidUserModel(`API ${api} requires a ${expected} model, received ${type}`);
}
function getOverride(user: UserProvider | undefined, model: AnyModel) {
	const overrides =
		model.type === "classifier"
			? user?.classifierModelOverrides
			: model.type === "image"
				? user?.imageModelOverrides
				: user?.modelOverrides;
	return overrides && Object.hasOwn(overrides, model.id) ? overrides[model.id] : undefined;
}

function composeCatalog(
	id: string,
	base: Provider | undefined,
	original: readonly AnyModel[],
	user?: UserProvider,
	extension?: ProviderConfigInput,
	oauth?: OAuthCredentials,
	native?: boolean,
): readonly AnyModel[] {
	const chat = original.filter((model) => isModelType(model, "chat"));
	const added = new Map<string, AnyModel>();
	for (const definition of user?.models ?? []) {
		const key = modelKey(definition);
		const existing = original.find((model) => modelKey(model) === key);
		if (native && existing) continue;
		if (definition.type === "image" || definition.type === "classifier") {
			const api = definition.api ?? existing?.api;
			const baseUrl = definition.baseUrl ?? user?.baseUrl ?? existing?.baseUrl ?? base?.baseUrl ?? original[0]?.baseUrl;
			if (!api || !baseUrl) throw new InvalidUserModel(`Model "${id}/${definition.id}" requires api and baseUrl`);
			checkApi(api, definition.type);
			const common = {
				provider: id,
				id: definition.id,
				api,
				baseUrl,
				name: definition.name ?? definition.id,
				input: definition.input ?? ["text" as const],
				inputLimits: definition.inputLimits,
				cost: definition.cost ?? ZERO_COST,
				headers: definition.headers,
			};
			added.set(
				key,
				definition.type === "image"
					? { ...common, type: "image", output: definition.output ?? ["image"] }
					: { ...common, type: "classifier", contextWindow: definition.contextWindow, compat: definition.compat },
			);
			continue;
		}
		const transport = userModelTransport(
			id,
			definition,
			user?.api ?? (user?.oauth || id === "radius" ? "pi-messages" : undefined),
			user?.baseUrl ?? base?.baseUrl,
			chat,
		);
		checkApi(transport.api, "chat");
		added.set(key, {
			name: definition.id,
			reasoning: false,
			input: ["text"],
			cost: ZERO_COST,
			contextWindow: 128000,
			maxTokens: 16384,
			...definition,
			...transport,
			provider: id,
			compat: mergeCompat(user?.compat, definition.compat),
		});
	}
	let models = original.map((model) => {
		const key = modelKey(model);
		const replacement = added.get(key);
		if (replacement && !native) {
			added.delete(key);
			return replacement;
		}
		if (native) return model;
		if (isModelType(model, "chat")) {
			if (user?.api) checkApi(user.api, "chat");
			if (user)
				return {
					...model,
					api: user.api ?? model.api,
					baseUrl: user.oauth ? model.baseUrl : (user.baseUrl ?? model.baseUrl),
					compat: mergeCompat(model.compat, user.compat),
				};
		}
		return !native && user?.baseUrl && !user.oauth ? { ...model, baseUrl: user.baseUrl } : model;
	});
	models.push(...added.values());
	if (extension?.models) {
		models = extension.models.map((definition) =>
			fromExtension(id, extension, definition, models, user?.baseUrl ?? base?.baseUrl),
		);
	} else if (extension?.baseUrl || extension?.api) {
		const { baseUrl, api } = extension;
		models = models.map((model) => ({
			...model,
			baseUrl: baseUrl ?? model.baseUrl,
			api: isModelType(model, "chat") ? (api ?? model.api) : model.api,
		}));
	}
	if (oauth && extension?.oauth?.modifyModels) {
		models = [
			...extension.oauth.modifyModels(
				models.filter((model) => isModelType(model, "chat")),
				oauth,
			),
			...models.filter((model) => !isModelType(model, "chat")),
		];
	}
	return models.map((model) => {
		const override = getOverride(user, model);
		if (!override) return model;
		if (isModelType(model, "chat")) return withOverride(model, override);
		const merged = {
			...model,
			...override,
			id: model.id,
			type: model.type,
			api: model.api,
			provider: model.provider,
			baseUrl: model.baseUrl,
			cost: { ...model.cost, ...override.cost },
			inputLimits: mergeInputLimits(model, override),
			headers: mergeHeaders(model.headers, override.headers),
		};
		if (model.type === "classifier") {
			const custom = user?.classifierModelOverrides?.[model.id];
			return {
				...merged,
				type: "classifier" as const,
				contextWindow: custom?.contextWindow ?? model.contextWindow,
				compat: { ...model.compat, ...custom?.compat },
			};
		}
		return { ...merged, type: "image" as const, output: user?.imageModelOverrides?.[model.id]?.output ?? model.output };
	});
}

export const requestBaseUrl = Symbol("request base URL");

function requestEndpoint<T extends object>(model: Model<Api>, options: T | undefined) {
	if (!options || !(requestBaseUrl in options)) return { model, options };
	const { [requestBaseUrl]: baseUrl, ...request } = options;
	return { model: typeof baseUrl === "string" ? { ...model, baseUrl } : model, options: request };
}

export function composeProvider(
	id: string,
	inherited: Provider | undefined,
	user: UserProvider | undefined,
	extension: ProviderConfigInput | undefined,
	ctx: AuthContext,
	resolver: ConfigValueResolver,
	native = false,
) {
	const base =
		!native && user?.oauth && user.baseUrl ? radiusProvider({ id, name: user.name, gateway: user.baseUrl }) : inherited;
	let catalog: readonly AnyModel[] | undefined;
	let chat: readonly Model<Api>[] | undefined;
	let current = extension;
	let oauthCredential: OAuthCredentials | undefined;
	const baseApis = new Set<string>();
	const nativeIds = new Set<string>();
	const baseImages = new Set<string>();
	const baseClassifiers = new Set<string>();
	const buildCatalog = (config: ProviderConfigInput | undefined) => {
		const original = base?.getAllModels?.() ?? base?.getModels() ?? [];
		return { original, models: composeCatalog(id, base, original, user, config, oauthCredential, native) };
	};
	const publishCatalog = ({ original, models }: ReturnType<typeof buildCatalog>) => {
		baseApis.clear();
		nativeIds.clear();
		baseImages.clear();
		baseClassifiers.clear();
		for (const api of base?.chatApis ?? []) baseApis.add(api);
		for (const api of base?.imageApis ?? []) baseImages.add(api);
		for (const api of base?.classifierApis ?? []) baseClassifiers.add(api);
		for (const model of original) {
			if (native) nativeIds.add(modelKey(model));
			if (model.type === "classifier") baseClassifiers.add(model.api);
			else if (model.type === "image") baseImages.add(model.api);
			else baseApis.add(model.api);
		}
		catalog = models;
		chat = undefined;
		return models;
	};
	const allModels = () => {
		return catalog ?? publishCatalog(buildCatalog(current));
	};
	const getConfiguredModelHeaders = (model: AnyModel): Record<string, string> | undefined => {
		if (
			!user?.models &&
			!user?.modelOverrides &&
			!user?.imageModelOverrides &&
			!user?.classifierModelOverrides &&
			!current?.models
		)
			return undefined;
		allModels();
		const definition = current?.models?.find(
			(entry) => entry.id === model.id && (entry.type ?? "chat") === (model.type ?? "chat"),
		);
		const userDefinition =
			!current?.models && !nativeIds.has(modelKey(model))
				? user?.models?.findLast((entry) => modelKey(entry) === modelKey(model))
				: undefined;
		const override = getOverride(user, model);
		const headers = mergeHeaders(definition?.headers ?? userDefinition?.headers, override?.headers);
		return Object.keys(headers).length ? headers : undefined;
	};

	const invalidate = () => {
		catalog = undefined;
		chat = undefined;
		baseApis.clear();
	};
	const setOAuth = (credential: OAuthCredentials | undefined) => {
		if (!extension?.oauth?.modifyModels || credential === oauthCredential) return;
		oauthCredential = credential;
		invalidate();
	};
	const nativeHeaderNames = new Set(native ? Object.keys(base?.headers ?? {}).map((name) => name.toLowerCase()) : []);
	const userHeaders = Object.fromEntries(
		Object.entries(user?.headers ?? {}).filter(([name]) => !nativeHeaderNames.has(name.toLowerCase())),
	);
	const headerReferences = mergeHeaders(userHeaders, extension?.headers);
	const headers = mergeHeaders<string | null>(base?.headers, headerReferences);
	const authHeader = extension?.authHeader ?? user?.authHeader ?? false;
	const rawKey = extension?.apiKey ?? user?.apiKey;
	const configured = async (auth: ModelAuth, context: AuthContext, signal?: AbortSignal): Promise<ModelAuth> => {
		if (authHeader && !auth.apiKey)
			throw new Error(`Provider "${id}" requires an API key for its authorization header`);
		const resolved = await resolveHeaders(headerReferences, context, resolver, signal);
		return {
			...auth,
			headers: mergeHeaders<string | null>(
				base?.headers,
				auth.headers,
				resolved,
				authHeader ? { Authorization: `Bearer ${auth.apiKey}` } : undefined,
			),
		};
	};
	const oauth = extension?.oauth ? adaptExtensionOAuth(extension.oauth) : base?.auth.oauth;
	const handler = base?.auth.apiKey;
	const apiKey: ApiKeyAuth | undefined =
		handler || rawKey !== undefined || !oauth
			? {
					name: handler?.name ?? "API key",
					login:
						handler?.login ??
						(async (interaction) => ({
							type: "api_key",
							key: await interaction.prompt({ type: "secret", message: "Enter API key" }),
						})),
					async check(input) {
						if (!input.credential && rawKey !== undefined) {
							if (rawKey.startsWith("!")) return { type: "api_key", source: "configured API key" };
							const key = await resolver.resolve(rawKey, input.signal, undefined, (name) => input.ctx.env(name));
							if (!key) return undefined;
							if (handler?.check && !(await handler.check({ ...input, credential: { type: "api_key", key } })))
								return undefined;
							return { type: "api_key", source: "configured API key" };
						}
						if (handler?.check) return handler.check(input);
						if (!handler) return input.credential?.key ? { type: "api_key", source: "stored credential" } : undefined;
						const result = await handler.resolve(input);
						return result ? { type: "api_key", source: result.source } : undefined;
					},
					async resolve(input) {
						const key = input.credential
							? input.credential.key
							: rawKey === undefined
								? undefined
								: await resolver.resolve(rawKey, input.signal, undefined, (name) => input.ctx.env(name));
						if (!input.credential && rawKey !== undefined && !key) return undefined;
						const credential = key ? { ...input.credential, type: "api_key" as const, key } : input.credential;
						const source = rawKey && !input.credential ? "configured API key" : "stored credential";
						const resolved = handler
							? await handler.resolve({ ...input, credential })
							: key
								? { auth: { apiKey: key }, env: credential?.env, source }
								: undefined;
						if (!resolved) return undefined;
						return {
							...resolved,
							auth: await configured(
								{ ...resolved.auth, apiKey: resolved.auth.apiKey ?? key },
								withEnvironment(input.ctx, resolved.env ?? credential?.env),
								input.signal,
							),
						};
					},
				}
			: undefined;

	const transports = new Map<string, ProviderStreams>();
	const streamApi = (model: Model<Api>): ProviderStreams => {
		allModels();
		if (base && baseApis.has(model.api)) return base;
		const cached = transports.get(model.api);
		if (cached) return cached;
		const factory = Object.hasOwn(transportFactories, model.api) ? transportFactories[model.api] : undefined;
		if (!factory) throw new Error(`No stream implementation registered for API "${model.api}"`);
		const transport = factory();
		transports.set(model.api, transport);
		return transport;
	};
	const customStream = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
		extension?.api === model.api ? extension.streamSimple?.(model, context, options) : undefined;
	const provider: Provider = {
		id,
		name: extension?.name ?? (native ? base?.name : user?.name) ?? base?.name ?? extension?.oauth?.name ?? id,
		baseUrl: extension?.baseUrl ?? (native ? base?.baseUrl : user?.baseUrl) ?? base?.baseUrl,
		headers,
		auth: {
			apiKey,
			oauth: oauth && {
				...oauth,
				async toAuth(credential) {
					return configured(await oauth.toAuth(credential), ctx);
				},
			},
		},
		getAllModels: allModels,
		getDefaultModelId: extension?.getDefaultModelId?.bind(extension) ?? base?.getDefaultModelId?.bind(base),
		getModels: () => {
			chat ??= allModels().filter((model) => isModelType(model, "chat"));
			return chat;
		},
		filterModels: base?.filterModels?.bind(base),
		filterAllModels: base?.filterAllModels?.bind(base),
		refreshModelsAuth: extension?.refreshModels ? undefined : base?.refreshModelsAuth,
		refreshModels:
			base?.refreshModels || extension?.refreshModels
				? async (context) => {
						if (base?.refreshModels) {
							await base.refreshModels({
								...context,
								publish: (publication) =>
									context.publish({
										...publication,
										update: () => {
											publication.update?.();
											invalidate();
										},
									}),
							});
						}
						if (extension?.refreshModels) {
							const next = { ...extension, models: await extension.refreshModels(context) };
							const nextCatalog = buildCatalog(next);
							await context.publish({
								update: () => {
									current = next;
									publishCatalog(nextCatalog);
								},
							});
						}
					}
				: undefined,
		stream: (input, context, request) => {
			const { model, options } = requestEndpoint(input, request);
			if (!extension?.streamSimple || extension.api !== model.api)
				return streamApi(model).stream(model, context, options);
			const reasoning = options && "reasoning" in options ? options.reasoning : undefined;
			const toolChoice = options && "toolChoice" in options ? options.toolChoice : undefined;
			return extension.streamSimple(model, context, {
				...options,
				toolChoice: toolChoice === "auto" || toolChoice === "none" ? toolChoice : undefined,
				reasoning:
					typeof reasoning === "string" && isThinkingLevel(reasoning) && reasoning !== "off" ? reasoning : undefined,
			});
		},
		streamSimple: (input, context, request) => {
			const { model, options } = requestEndpoint(input, request);
			return customStream(model, context, options) ?? streamApi(model).streamSimple(model, context, options);
		},

		fetchDeferred: base?.fetchDeferred?.bind(base),
		cancelDeferred: base?.cancelDeferred?.bind(base),
		async generateImages(model, context, options) {
			allModels();
			const custom = Object.hasOwn(extension?.images ?? {}, model.api) && extension?.images?.[model.api];
			if (custom) return custom.generateImages(model, context, options);
			if (base?.generateImages && baseImages.has(model.api)) return base.generateImages(model, context, options);
			const implementation = (await import("@earendil-works/pi-ai/compat")).getImagesApiProvider(model.api);
			if (!implementation) throw new Error(`No image implementation registered for API "${model.api}"`);
			return implementation.generateImages(model, context, options);
		},
		async classify(model, context, options) {
			allModels();
			const custom = Object.hasOwn(extension?.classifiers ?? {}, model.api) && extension?.classifiers?.[model.api];
			if (custom) return custom.classify(model, context, options);
			if (base?.classify && baseClassifiers.has(model.api)) return base.classify(model, context, options);
			const implementation = (await import("@earendil-works/pi-ai/compat")).getClassifierApiProvider(model.api);
			if (!implementation) throw new Error(`No classifier implementation registered for API "${model.api}"`);
			return implementation.classify(model, context, options);
		},
	};
	return {
		provider,
		setOAuth,
		getConfiguredModelHeaders,
		async resolveCompatibilityHeaders(model: AnyModel) {
			const references = mergeHeaders(headerReferences, getConfiguredModelHeaders(model));
			return mergeHeaders<string | null>(base?.headers, model.headers, await resolveHeaders(references, ctx, resolver));
		},
		validate: () => {
			allModels();
		},
	};
}
