import { exec } from "node:child_process";
import { promisify } from "node:util";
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
import type { ModelOverride, UserProvider } from "./config.ts";
import { adaptExtensionOAuth } from "./login.ts";
import { isThinkingLevel, THINKING_LEVELS } from "./thinking.ts";
import { transportFactories } from "./transports.ts";
import type { ProviderConfigInput, ProviderModelConfig } from "./types.ts";

export class InvalidUserModel extends Error {}

export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const execute = promisify(exec);

async function configValue(value: string, ctx: AuthContext, signal?: AbortSignal): Promise<string | undefined> {
	if (value.startsWith("!")) {
		try {
			const { stdout } = await execute(value.slice(1), {
				signal,
				timeout: 10_000,
				maxBuffer: 64 * 1024,
				windowsHide: true,
			});
			return stdout.trim() || undefined;
		} catch (error) {
			signal?.throwIfAborted();
			// Child process errors can contain the configured command and its output.
			const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
			throw new Error(`Configured credential helper failed (code ${code})`);
		}
	}
	let resolved = "";
	let end = 0;
	for (const match of value.matchAll(/\$([$!])|\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}|\$([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
		const name = match[2] ?? match[3];
		const replacement = name ? await ctx.env(name) : match[1];
		if (replacement === undefined) return undefined;
		resolved += value.slice(end, match.index) + replacement;
		end = match.index + match[0].length;
	}
	return resolved + value.slice(end);
}

export function resolveHeaders(
	headers: Record<string, string>,
	ctx: AuthContext,
	signal?: AbortSignal,
): Promise<Record<string, string>>;
export function resolveHeaders(
	headers: ProviderHeaders,
	ctx: AuthContext,
	signal?: AbortSignal,
): Promise<ProviderHeaders>;
export async function resolveHeaders(
	headers: ProviderHeaders,
	ctx: AuthContext,
	signal?: AbortSignal,
): Promise<ProviderHeaders> {
	return Object.fromEntries(
		await Promise.all(
			Object.entries(headers).map(async ([name, raw]) => {
				const value = raw === null ? null : await configValue(raw, ctx, signal);
				if (value === undefined) throw new Error(`Could not resolve configured header "${name}"`);
				return [name, value];
			}),
		),
	);
}

export function withEnvironment(ctx: AuthContext, env?: Record<string, string>): AuthContext {
	return env
		? {
				env: async (name) => (Object.hasOwn(env, name) ? env[name] : ctx.env(name)),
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

function withOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const baseImages = model.inputLimits?.images;
	const images = override.inputLimits?.images;
	const sampling: SamplingParamsByThinkingLevel = {};
	for (const level of THINKING_LEVELS) {
		const base = model.samplingParamsByThinkingLevel?.[level];
		const overrides = override.samplingParamsByThinkingLevel?.[level];
		if (base || overrides) sampling[level] = { ...base, ...overrides };
	}
	return {
		...model,
		...override,
		cost: { ...model.cost, ...override.cost },
		compat: mergeCompat(model.compat, override.compat),
		headers: mergeHeaders(model.headers, override.headers),
		thinkingLevelMap: { ...model.thinkingLevelMap, ...override.thinkingLevelMap },
		inputLimits:
			model.inputLimits || override.inputLimits
				? {
						...model.inputLimits,
						...override.inputLimits,
						images:
							baseImages || images
								? {
										...baseImages,
										...images,
										resize:
											baseImages?.resize || images?.resize ? { ...baseImages?.resize, ...images?.resize } : undefined,
									}
								: undefined,
					}
				: undefined,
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
	const added = new Map<string, Model<Api>>();
	for (const definition of user?.models ?? []) {
		if (native && chat.some((model) => model.id === definition.id)) continue;
		const transport = userModelTransport(
			id,
			definition,
			user?.api ?? (user?.oauth || id === "radius" ? "pi-messages" : undefined),
			user?.baseUrl ?? base?.baseUrl,
			chat,
		);
		added.set(definition.id, {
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
		if (isModelType(model, "chat")) {
			const replacement = added.get(model.id);
			if (replacement && !native) {
				added.delete(model.id);
				return replacement;
			}
			if (native) {
				added.delete(model.id);
				return model;
			}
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
		const override =
			user?.modelOverrides && Object.hasOwn(user.modelOverrides, model.id) ? user.modelOverrides[model.id] : undefined;
		return isModelType(model, "chat") && override ? withOverride(model, override) : model;
	});
}

export function composeProvider(
	id: string,
	inherited: Provider | undefined,
	user: UserProvider | undefined,
	extension: ProviderConfigInput | undefined,
	ctx: AuthContext,
	native = false,
) {
	const base =
		!native && user?.oauth && user.baseUrl ? radiusProvider({ id, name: user.name, gateway: user.baseUrl }) : inherited;
	let catalog: readonly AnyModel[] | undefined;
	let chat: readonly Model<Api>[] | undefined;
	let current = extension;
	let oauthCredential: OAuthCredentials | undefined;
	const baseApis = new Set<string>();
	const nativeChatIds = new Set<string>();
	const buildCatalog = (config: ProviderConfigInput | undefined) => {
		const original = base?.getAllModels?.() ?? base?.getModels() ?? [];
		return { original, models: composeCatalog(id, base, original, user, config, oauthCredential, native) };
	};
	const publishCatalog = ({ original, models }: ReturnType<typeof buildCatalog>) => {
		baseApis.clear();
		nativeChatIds.clear();
		for (const model of original) {
			if (!isModelType(model, "chat")) continue;
			baseApis.add(model.api);
			if (native) nativeChatIds.add(model.id);
		}
		catalog = models;
		chat = undefined;
		return models;
	};
	const allModels = () => {
		return catalog ?? publishCatalog(buildCatalog(current));
	};
	const getConfiguredModelHeaders = (model: AnyModel): Record<string, string> | undefined => {
		if (!user?.models && !user?.modelOverrides && !current?.models) return undefined;
		allModels();
		const definition = current?.models?.find(
			(entry) => entry.id === model.id && (entry.type ?? "chat") === (model.type ?? "chat"),
		);
		const userDefinition =
			!current?.models && !nativeChatIds.has(model.id)
				? user?.models?.find((entry) => entry.id === model.id)
				: undefined;
		const override =
			isModelType(model, "chat") && user?.modelOverrides && Object.hasOwn(user.modelOverrides, model.id)
				? user.modelOverrides[model.id]
				: undefined;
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
		const resolved = await resolveHeaders(headerReferences, context, signal);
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
							const key = await configValue(rawKey, input.ctx, input.signal);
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
								: await configValue(rawKey, input.ctx, input.signal);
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
		stream: (model, context, options) => {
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
		streamSimple: (model, context, options) =>
			customStream(model, context, options) ?? streamApi(model).streamSimple(model, context, options),
		fetchDeferred: base?.fetchDeferred?.bind(base),
		cancelDeferred: base?.cancelDeferred?.bind(base),
		generateImages: extension?.images
			? (model, context, options) => {
					const implementation = extension.images?.[model.api];
					if (implementation) return implementation.generateImages(model, context, options);
					if (base?.generateImages) return base.generateImages(model, context, options);
					throw new Error(`No image implementation registered for API "${model.api}"`);
				}
			: base?.generateImages?.bind(base),
		classify: extension?.classifiers
			? (model, context, options) => {
					const implementation = extension.classifiers?.[model.api];
					if (implementation) return implementation.classify(model, context, options);
					if (base?.classify) return base.classify(model, context, options);
					throw new Error(`No classifier implementation registered for API "${model.api}"`);
				}
			: base?.classify?.bind(base),
	};
	return {
		provider,
		setOAuth,
		getConfiguredModelHeaders,
		async resolveCompatibilityHeaders(model: AnyModel) {
			const references = mergeHeaders(headerReferences, getConfiguredModelHeaders(model));
			return mergeHeaders<string | null>(base?.headers, model.headers, await resolveHeaders(references, ctx));
		},
		validate: () => {
			allModels();
		},
	};
}
