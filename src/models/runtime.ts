import { join } from "node:path";
import {
	type AnyModel,
	type Api,
	type AssistantMessage,
	type AuthCheck,
	type AuthInteraction,
	type AuthResult,
	type AuthType,
	type Credential,
	createModels,
	defaultProviderAuthContext,
	InMemoryCredentialStore,
	isModelType,
	type LoginOptions,
	lazyStream,
	type Model,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type MutableModels,
	type OAuthCredential,
	type OAuthLoginCallbacks,
	type Provider,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { builtinProviderFactories } from "./builtins.ts";
import { loadModelConfig, type ModelConfig } from "./config.ts";
import { runtimeCredentials } from "./credentials.ts";
import { loginInteraction, oauthProviders } from "./login.ts";
import {
	composeProvider,
	InvalidUserModel,
	mergeHeaders,
	resolveHeaders,
	withEnvironment,
	ZERO_COST,
} from "./provider.ts";
import { type ProviderObservers, type StreamOptions, streamSimple, VIRTUAL_MODEL_API } from "./stream.ts";
import { effectiveThinkingLevel, THINKING_LEVELS } from "./thinking.ts";
import type {
	AuthStatus,
	CreateModelRuntimeOptions,
	ModelRuntimeAuthOverrides,
	ProviderConfigInput,
	ModelRuntime as Runtime,
	VirtualModelDefinition,
} from "./types.ts";

type ExtensionProvider = { native?: Provider; config?: ProviderConfigInput };
type Composition = ReturnType<typeof composeProvider>;

export interface ModelRuntimeOptions extends CreateModelRuntimeOptions {
	providerFactories?: Readonly<Record<string, () => Provider>>;
	authContext?: NonNullable<Parameters<typeof createModels>[0]>["authContext"];
	observers?: ProviderObservers;
}

export class ModelRuntime implements Runtime {
	readonly #options: ModelRuntimeOptions;
	readonly #path: string | undefined;
	readonly #models: MutableModels;
	readonly #credentials: ReturnType<typeof runtimeCredentials>;
	readonly #context: ReturnType<typeof defaultProviderAuthContext>;
	readonly #factories: ReadonlyMap<string, () => Provider>;
	readonly #builtins = new Map<string, Provider>();
	readonly #extensions = new Map<string, ExtensionProvider>();
	readonly #composed = new Map<string, Composition>();
	readonly #oauth = new Map<string, OAuthCredential>();
	readonly #stored = new Map<string, Credential["type"]>();
	readonly #availability = new Map<string, { models: readonly AnyModel[]; check?: AuthCheck }>();
	readonly #virtual = new Map<string, Map<string, { definition: VirtualModelDefinition; model: Model<Api> }>>();
	#config: ModelConfig;
	#catalog: readonly AnyModel[] | undefined;
	#refreshQueue: Promise<unknown> = Promise.resolve();

	private constructor(options: ModelRuntimeOptions, config: ModelConfig, path: string | undefined) {
		this.#options = options;
		this.#path = path;
		this.#config = config;
		this.#factories = new Map(Object.entries(options.providerFactories ?? builtinProviderFactories));
		this.#context = options.authContext ?? defaultProviderAuthContext();
		this.#credentials = runtimeCredentials(options.credentials ?? new InMemoryCredentialStore());
		this.#models = createModels({
			credentials: this.#credentials.credentials,
			modelsStore: options.modelsStore,
			authContext: this.#context,
		});
	}

	static async create(options: ModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const path =
			options.modelsPath === null
				? undefined
				: (options.modelsPath ?? (options.agentDir ? join(options.agentDir, "models.json") : undefined));
		const factories = options.providerFactories ?? builtinProviderFactories;
		const config = await loadModelConfig(path, (id) => Object.hasOwn(factories, id));
		options.signal?.throwIfAborted();
		const runtime = new ModelRuntime(options, config, path);
		for (const entry of await runtime.listCredentials({ signal: options.signal }))
			runtime.#stored.set(entry.providerId, entry.type);
		if (options.refreshOnCreate ?? options.allowModelNetwork) {
			const timeout =
				options.modelRefreshTimeoutMs === undefined ? undefined : AbortSignal.timeout(options.modelRefreshTimeoutMs);
			const signal =
				options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
			await runtime.#refresh({ allowNetwork: options.allowModelNetwork ?? false, signal });
		}
		return runtime;
	}

	getProviderIds(): readonly string[] {
		return [
			...new Set([
				...this.#factories.keys(),
				...this.#config.providers.keys(),
				...this.#extensions.keys(),
				...this.#virtual.keys(),
			]),
		];
	}

	getProviders(): readonly Provider[] {
		const config = this.#config;
		const providers = this.getProviderIds().flatMap((id) => this.getProvider(id) ?? []);
		return this.#config === config ? providers : this.getProviders();
	}

	getProvider(id: string): Provider | undefined {
		const existing = this.#composed.get(id);
		if (existing) return existing.provider;
		let composition: Composition | undefined;
		try {
			composition = this.#compose(id);
			if (this.#config.providers.get(id)?.models?.length) composition?.validate();
		} catch (error) {
			if (!(error instanceof InvalidUserModel)) throw error;
			const { providers } = this.#config;
			this.#config = { providers: new Map(), error: `Invalid models.json (${this.#path}): ${error.message}` };
			for (const provider of providers.keys()) this.#publish(provider, undefined);
			composition = this.#compose(id);
		}
		if (composition) this.#publish(id, composition);
		return composition?.provider;
	}

	#compose(id: string, extension = this.#extensions.get(id)): Composition | undefined {
		const user = this.#config.providers.get(id);
		let base = extension?.native ?? this.#builtins.get(id);
		if (!base) {
			base = this.#factories.get(id)?.();
			if (base) this.#builtins.set(id, base);
		}
		if (!base && !user && !extension?.config) return undefined;
		const composition = composeProvider(
			id,
			base,
			user,
			extension?.config,
			this.#context,
			extension?.native !== undefined,
		);
		composition.setOAuth(this.#oauth.get(id));
		return composition;
	}

	#publish(id: string, composition: Composition | undefined): void {
		this.#catalog = undefined;
		this.#availability.delete(id);
		if (composition) {
			this.#composed.set(id, composition);
			this.#models.setProvider(composition.provider);
		} else {
			this.#composed.delete(id);
			this.#models.deleteProvider(id);
		}
	}

	#getVirtual(id: string): Model<Api>[] {
		return Array.from(this.#virtual.get(id)?.values() ?? [], ({ model }) => model);
	}

	getModels: Runtime["getModels"] = (id) => this.getModelsOfType("chat", id);
	getModel: Runtime["getModel"] = (id, model) => this.getModelOfType("chat", id, model);

	getAllModels: Runtime["getAllModels"] = (id) => {
		if (id !== undefined) {
			this.getProvider(id);
			return [...this.#models.getAllModels(id), ...this.#getVirtual(id)];
		}
		if (this.#catalog) return this.#catalog;
		const config = this.#config;
		const catalog = this.getProviderIds().flatMap((provider) => this.getAllModels(provider));
		if (this.#config !== config) return this.getAllModels();
		this.#catalog = catalog;
		return catalog;
	};

	getModelsOfType: Runtime["getModelsOfType"] = (type, id) =>
		this.getAllModels(id).filter((model) => isModelType(model, type));

	getModelOfType: Runtime["getModelOfType"] = (type, provider, id) =>
		this.getModelsOfType(type, provider).find((model) => model.id === id);

	getPhysicalModel: Runtime["getPhysicalModel"] = (provider, id) => {
		this.getProvider(provider);
		const model = this.#models.getModel(provider, id);
		return model?.api === VIRTUAL_MODEL_API ? undefined : model;
	};

	checkAuth: Runtime["checkAuth"] = async (id, options) => {
		const provider = this.getProvider(id);
		if (!provider) return undefined;
		const check = await this.#models.checkAuth(id, options);
		if (this.#composed.get(id)?.provider === provider) {
			const previous = this.#availability.get(id);
			this.#availability.set(id, { models: check ? (previous?.models ?? this.#models.getAllModels(id)) : [], check });
		}
		return check;
	};

	getAllAvailable: Runtime["getAllAvailable"] = async (id, options) => {
		const ids = id === undefined ? this.getProviderIds() : [id];
		return (
			await Promise.all(
				ids.map(async (providerId) => {
					const provider = this.getProvider(providerId);
					const virtual = this.#getVirtual(providerId);
					if (!provider) return virtual;
					const check = await this.#models.checkAuth(providerId, options);
					let models: readonly AnyModel[] = [];
					if (check) {
						models = this.#models.getAllModels(providerId);
						if (provider.filterAllModels || provider.filterModels) {
							const credential = await this.#credentials.credentials.read(providerId, options);
							if (provider.filterAllModels) models = provider.filterAllModels(models, credential);
							else if (provider.filterModels) {
								const allowed = new Set(
									provider.filterModels(provider.getModels(), credential).map((model) => model.id),
								);
								models = models.filter((model) => !isModelType(model, "chat") || allowed.has(model.id));
							}
						}
					}
					if (this.#composed.get(providerId)?.provider === provider)
						this.#availability.set(providerId, { models, check });
					return [...models, ...virtual];
				}),
			)
		).flat();
	};

	getAvailable: Runtime["getAvailable"] = (id, options) => this.getAvailableOfType("chat", id, options);
	getAvailableOfType: Runtime["getAvailableOfType"] = async (type, id, options) =>
		(await this.getAllAvailable(id, options)).filter((model) => isModelType(model, type));

	getAvailableSnapshot: Runtime["getAvailableSnapshot"] = () =>
		this.getProviderIds().flatMap((id) => {
			const snapshot = this.#availability.get(id);
			const models = snapshot?.models ?? (this.getProviderAuthStatus(id).configured ? this.getModels(id) : []);
			return [
				...models.filter((model) => isModelType(model, "chat")).filter((model) => model.api !== VIRTUAL_MODEL_API),
				...this.#getVirtual(id),
			];
		});

	getError(): string | undefined {
		return this.#config.error;
	}

	getProviderAuthStatus(id: string): AuthStatus {
		const snapshot = this.#availability.get(id);
		const check = snapshot?.check;
		const key = this.#extensions.get(id)?.config?.apiKey ?? this.#config.providers.get(id)?.apiKey;
		const stored = this.#stored.get(id);
		if (this.#credentials.keys.has(id)) return { configured: true, source: "runtime" };
		if (stored)
			return {
				configured: snapshot ? !!check : !!this.getProvider(id)?.auth[stored === "oauth" ? "oauth" : "apiKey"],
				source: "stored",
				label: check?.source,
			};
		if (check?.source === "configured API key" || (!snapshot && key && (key.startsWith("!") || !key.includes("$")))) {
			return {
				configured: true,
				source:
					this.#extensions.get(id)?.config?.apiKey !== undefined
						? "fallback"
						: key?.startsWith("!")
							? "models_json_command"
							: "models_json_key",
				label: check?.source,
			};
		}
		return check ? { configured: true, source: "environment", label: check.source } : { configured: false };
	}

	hasConfiguredAuth(id: string): boolean {
		return this.getProviderAuthStatus(id).configured;
	}

	isUsingOAuth(id: string): boolean {
		const snapshot = this.#availability.get(id);
		return (
			!this.#credentials.keys.has(id) &&
			(snapshot
				? snapshot.check?.type === "oauth"
				: this.#stored.get(id) === "oauth" && this.getProvider(id)?.auth.oauth !== undefined)
		);
	}
	isUsingSubscription(id: string): boolean {
		return this.isUsingOAuth(id) && this.getProvider(id)?.auth.oauth?.isSubscription === true;
	}

	getCompatibilityRequestConfig(model: Model<Api>): ReturnType<Runtime["getCompatibilityRequestConfig"]> {
		const user = this.#config.providers.get(model.provider);
		const extension = this.#extensions.get(model.provider)?.config;
		return {
			headers: { ...this.getProvider(model.provider)?.headers, ...model.headers },
			authHeader: extension?.authHeader ?? user?.authHeader ?? false,
		};
	}

	async resolveCompatibilityRequestConfig(
		model: Model<Api>,
	): Promise<ReturnType<Runtime["getCompatibilityRequestConfig"]>> {
		const config = this.getCompatibilityRequestConfig(model);
		const composition = this.#composed.get(model.provider);
		return composition && !config.authHeader
			? { ...config, headers: await composition.resolveCompatibilityHeaders(model) }
			: config;
	}

	async #requestModel<T extends AnyModel>(model: T, options?: ModelRuntimeAuthOverrides): Promise<T> {
		this.getProvider(model.provider);
		const raw = this.#composed.get(model.provider)?.getConfiguredModelHeaders(model);
		if (!raw) return model;
		const headers = await resolveHeaders(raw, withEnvironment(this.#context, options?.env), options?.signal);
		return { ...model, headers: mergeHeaders(model.headers, headers) };
	}

	async getAuth(id: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(model: string | AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined> {
		if (typeof model === "string") {
			this.getProvider(model);
			return this.#models.getAuth(model, overrides);
		}
		return this.#models.getAuth(await this.#requestModel(model, overrides), overrides);
	}

	setRuntimeApiKey: Runtime["setRuntimeApiKey"] = async (id, apiKey, options) => {
		options?.signal?.throwIfAborted();
		this.#credentials.keys.set(id, apiKey);
		await this.getAllAvailable(id, options);
	};

	removeRuntimeApiKey: Runtime["removeRuntimeApiKey"] = async (id, options) => {
		options?.signal?.throwIfAborted();
		this.#credentials.keys.delete(id);
		await this.getAllAvailable(id, options);
	};

	settleCredentialWrites: Runtime["settleCredentialWrites"] = () => this.#credentials.settle();
	listCredentials: Runtime["listCredentials"] = (options) => this.#credentials.credentials.list(options);

	stream: Runtime["stream"] = (model, context, options) =>
		lazyStream(
			model,
			async () => {
				if (model.api === VIRTUAL_MODEL_API)
					throw new Error(`Virtual model "${model.provider}/${model.id}" requires streamSimple or a physical route`);
				return this.#models.stream(await this.#requestModel(model, options), context, options);
			},
			undefined,
			options?.signal,
		);

	complete: Runtime["complete"] = (model, context, options) => this.stream(model, context, options).result();

	streamSimple(model: Model<Api>, context: Parameters<Runtime["streamSimple"]>[1], options?: StreamOptions) {
		return streamSimple(
			this,
			async (physical, transcript, request) =>
				this.#models.streamSimple(await this.#requestModel(physical, request), transcript, request),
			model,
			context,
			options,
			this.#options.observers,
		);
	}

	completeSimple: Runtime["completeSimple"] = (model, context, options) =>
		this.streamSimple(model, context, options).result();

	streamDeferred: Runtime["streamDeferred"] = (model, handle, options) =>
		lazyStream(
			model,
			async () => this.#models.streamDeferred(await this.#requestModel(model, options), handle, options),
			undefined,
			options?.signal,
		);

	fetchDeferred: Runtime["fetchDeferred"] = (model, handle, options) =>
		this.streamDeferred(model, handle, options).result();

	cancelDeferred: Runtime["cancelDeferred"] = async (model, handle, options) =>
		this.#models.cancelDeferred(await this.#requestModel(model, options), handle, options);

	generateImages: Runtime["generateImages"] = async (model, context, options) => {
		this.getProvider(model.provider);
		return this.#models.generateImages(model, context, options);
	};

	classify: Runtime["classify"] = async (model, context, options) => {
		this.getProvider(model.provider);
		return this.#models.classify(model, context, options);
	};

	getOAuthProviders(): Provider[] {
		return oauthProviders(this.getProviders());
	}

	async login(id: string, callbacks: OAuthLoginCallbacks): Promise<Credential>;
	async login(id: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential>;
	async login(
		id: string,
		input: AuthType | OAuthLoginCallbacks,
		interaction?: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		this.getProvider(id);
		const type = typeof input === "string" ? input : "oauth";
		const callbacks = typeof input === "string" ? interaction : loginInteraction(input);
		if (!callbacks) throw new Error("Login requires interaction callbacks");
		const credential = await this.#models.login(id, type, callbacks, options);
		this.#stored.set(id, credential.type);
		this.#setOAuth(id, credential.type === "oauth" ? credential : undefined);
		await this.getAllAvailable(id);
		return credential;
	}

	logout: Runtime["logout"] = async (id, options) => {
		await this.#models.logout(id, options);
		this.#stored.delete(id);
		this.#setOAuth(id, undefined);
		await this.getAllAvailable(id);
	};

	#setOAuth(id: string, credential: OAuthCredential | undefined): void {
		if (credential) this.#oauth.set(id, credential);
		else this.#oauth.delete(id);
		this.#composed.get(id)?.setOAuth(credential);
		this.#catalog = undefined;
	}

	refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
		const refresh = this.#refreshQueue.then(async () => {
			const config = await loadModelConfig(this.#path, (id) => this.#factories.has(id));
			if (options?.signal?.aborted) return { aborted: true, errors: new Map<string, Error>() };
			const changed = new Set([...this.#config.providers.keys(), ...config.providers.keys()]);
			const previous = this.#config;
			this.#config = config;
			this.#catalog = undefined;
			for (const id of changed) {
				if (
					JSON.stringify(previous.providers.get(id)) !== JSON.stringify(config.providers.get(id)) &&
					this.#composed.has(id)
				) {
					this.#publish(id, undefined);
					this.getProvider(id);
				}
			}
			return this.#refresh(options);
		});
		this.#refreshQueue = refresh.catch(() => undefined);
		return refresh;
	}

	async #refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
		const ids = options?.providers ?? this.getProviderIds();
		const errors = new Map<string, Error>();
		await Promise.all(
			ids.map(async (id) => {
				try {
					this.getProvider(id);
					if (!this.#extensions.get(id)?.config?.oauth?.modifyModels) return;
					const stored = await this.#credentials.credentials.read(id, options);
					this.#setOAuth(id, stored?.type === "oauth" ? stored : undefined);
				} catch (error) {
					if (!options?.signal?.aborted) errors.set(id, error instanceof Error ? error : new Error(String(error)));
				}
			}),
		);
		const result = await this.#models.refresh({ allowNetwork: false, ...options, providers: ids });
		for (const [id, error] of result.errors) errors.set(id, error);
		this.#catalog = undefined;
		if (!result.aborted)
			await Promise.all(
				ids.map(async (id) => {
					try {
						await this.getAllAvailable(id, options);
					} catch (error) {
						if (!options?.signal?.aborted) errors.set(id, error instanceof Error ? error : new Error(String(error)));
					}
				}),
			);
		return { aborted: result.aborted || options?.signal?.aborted === true, errors };
	}

	registerProvider(provider: Provider): void;
	registerProvider(id: string, config: ProviderConfigInput): void;
	registerProvider(provider: Provider | string, config?: ProviderConfigInput): void {
		if (typeof provider !== "string") {
			this.registerNativeProvider(provider);
			return;
		}
		if (!config) throw new Error(`Provider "${provider}" requires a configuration`);
		const previous = this.#extensions.get(provider);
		const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
		const merged = { ...previous?.config, ...defined };
		if (merged.streamSimple && !merged.api)
			throw new Error(`Provider "${provider}" requires api when registering streamSimple`);
		this.#register(provider, { config: merged });
	}

	registerNativeProvider(provider: Provider): void {
		this.#register(provider.id, { native: provider });
	}

	#register(id: string, extension: ExtensionProvider): void {
		if (!id.trim()) throw new Error("Provider id must not be empty");
		const composition = this.#compose(id, extension);
		composition?.validate();
		for (const model of composition?.provider.getModels() ?? []) {
			if (this.#virtual.get(id)?.has(model.id))
				throw new Error(`Physical model "${id}/${model.id}" conflicts with a virtual model`);
		}
		this.#extensions.set(id, extension);
		this.#publish(id, composition);
	}

	unregisterProvider(id: string): void {
		if (!this.#extensions.delete(id)) return;
		this.#publish(id, undefined);
	}

	getRegisteredProviderConfig(id: string): ProviderConfigInput | undefined {
		return this.#extensions.get(id)?.config;
	}
	getRegisteredNativeProvider(id: string): Provider | undefined {
		return this.#extensions.get(id)?.native;
	}
	getRegisteredProviderIds(): readonly string[] {
		return [...this.#extensions.keys()];
	}

	registerVirtualModel(definition: VirtualModelDefinition): void {
		const { provider, id, name } = definition;
		if (this.getPhysicalModel(provider, id))
			throw new Error(`Virtual model "${provider}/${id}" conflicts with a physical model`);
		const levels = definition.thinkingLevels?.length ? definition.thinkingLevels : ["off"];
		const map: ThinkingLevelMap = Object.fromEntries(
			THINKING_LEVELS.map((level) => [level, levels.includes(level) ? level : null]),
		);
		const model: Model<Api> = {
			provider,
			id,
			name,
			api: VIRTUAL_MODEL_API,
			baseUrl: "",
			reasoning: levels.some((level) => level !== "off"),
			thinkingLevelMap: map,
			input: definition.input ?? ["text", "image"],
			cost: ZERO_COST,
			contextWindow: definition.contextWindow ?? 0,
			maxTokens: definition.maxTokens ?? 0,
		};
		const entries = this.#virtual.get(provider) ?? new Map();
		entries.set(id, { definition, model });
		this.#virtual.set(provider, entries);
		this.#catalog = undefined;
	}

	unregisterVirtualModel(provider: string, id: string): void {
		const entries = this.#virtual.get(provider);
		if (entries?.delete(id)) this.#catalog = undefined;
		if (entries?.size === 0) this.#virtual.delete(provider);
	}

	resolveModel: Runtime["resolveModel"] = async (model, messages, options) => {
		const thinkingLevel = effectiveThinkingLevel(model, { explicit: options.thinkingLevel });
		if (model.api !== VIRTUAL_MODEL_API) return { model, thinkingLevel };
		const entry = this.#virtual.get(model.provider)?.get(model.id);
		if (!entry) throw new Error(`Unknown virtual model "${model.provider}/${model.id}"`);
		const physicalResponse = (response: AssistantMessage | undefined) => {
			if (!response) return undefined;
			const previous = this.getPhysicalModel(response.provider, response.model);
			return previous && { model: previous, thinkingLevel: response.thinkingLevel };
		};
		const previous = messages.findLast(
			(message) => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted",
		);
		const failed = physicalResponse(options.failed);
		options.signal?.throwIfAborted();
		const route = await entry.definition.route({
			...options,
			state: options.reason === "direct" ? undefined : options.state,
			model: entry.model,
			messages,
			thinkingLevel,
			previous: previous?.role === "assistant" ? physicalResponse(previous) : undefined,
			failed: options.failed && failed ? { ...failed, message: options.failed } : undefined,
		});
		options.signal?.throwIfAborted();
		const physical = this.getPhysicalModel(route.model.provider, route.model.id);
		if (!physical)
			throw new Error(`Virtual model routed to unknown physical model "${route.model.provider}/${route.model.id}"`);
		if (!(await this.checkAuth(physical.provider, options)))
			throw new Error(`Provider is not configured: ${physical.provider}`);
		return {
			model: physical,
			thinkingLevel: effectiveThinkingLevel(physical, { explicit: route.thinkingLevel }),
			state: options.reason === "direct" ? undefined : route.state,
		};
	};
}
