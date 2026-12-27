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
import { type ConfigValueOptions, ConfigValueResolver } from "../config/index.ts";
import {
	builtinProviderFactories,
	credentialNames,
	hasAmbientCredential,
	providerAuthEnvironment,
} from "./builtins.ts";
import { loadModelConfig, type ModelConfig, providerCredentialEnvironment, validateModelProvider } from "./config.ts";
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
import {
	dispatchStream,
	type ProviderObservers,
	type ResolveRoute,
	type StreamOptions,
	simpleToolChoice,
	VIRTUAL_MODEL_API,
} from "./stream.ts";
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

/** How long a login waits for the provider's model catalog when the runtime sets no refresh timeout. */
const LOGIN_REFRESH_TIMEOUT_MS = 15_000;

const apiKeySubscriptionProviders = new Set(["kimi-coding", "cline-pass", "zai", "zai-coding-cn"]);

export interface ModelRuntimeOptions extends CreateModelRuntimeOptions {
	providerFactories?: Readonly<Record<string, () => Provider>>;
	authContext?: NonNullable<Parameters<typeof createModels>[0]>["authContext"];
	observers?: ProviderObservers;
	configValues?: ConfigValueOptions;
}

export class ModelRuntime implements Runtime {
	readonly #options: ModelRuntimeOptions;
	readonly #path: string | undefined;
	readonly #selectedProvider: string | undefined;
	readonly #models: MutableModels;
	readonly #values: ConfigValueResolver;
	readonly #shutdown = new AbortController();
	readonly #credentials: ReturnType<typeof runtimeCredentials>;
	readonly #context: ReturnType<typeof defaultProviderAuthContext>;
	readonly #factories: ReadonlyMap<string, () => Provider>;
	readonly #builtins = new Map<string, Provider>();
	readonly #extensions = new Map<string, ExtensionProvider>();
	readonly #composed = new Map<string, Composition>();
	readonly #oauth = new Map<string, OAuthCredential>();
	readonly #stored = new Map<string, Credential["type"]>();
	readonly #authChecks = new Map<string, AuthCheck | undefined>();
	readonly #availability = new Map<string, readonly AnyModel[]>();
	readonly #virtual = new Map<
		string,
		Map<string, { definition: VirtualModelDefinition; model: Model<Api>; state?: unknown }>
	>();
	#config: ModelConfig;
	#catalog: readonly AnyModel[] | undefined;
	#refreshQueue: Promise<unknown> = Promise.resolve();

	private constructor(options: ModelRuntimeOptions, config: ModelConfig, path: string | undefined) {
		this.#options = options;
		this.#path = path;
		this.#selectedProvider = options.selectedProvider?.trim().toLowerCase();
		this.#values = new ConfigValueResolver(options.configValues ?? { cwd: process.cwd() });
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
		const selected = options.selectedProvider?.trim().toLowerCase();
		const config = await loadModelConfig(path, (id) => Object.hasOwn(factories, id), selected);
		options.signal?.throwIfAborted();
		const runtime = new ModelRuntime(options, config, path);
		if (selected === undefined) {
			for (const entry of await runtime.listCredentials({ signal: options.signal }))
				runtime.#stored.set(entry.providerId, entry.type);
		} else {
			for (const id of runtime.#catalogProviderIds()) {
				const credential = await runtime.#credentials.credentials.read(id, { signal: options.signal });
				if (credential) runtime.#stored.set(id, credential.type);
			}
		}
		if (options.refreshOnCreate ?? options.allowModelNetwork) {
			const timeout =
				options.modelRefreshTimeoutMs === undefined ? undefined : AbortSignal.timeout(options.modelRefreshTimeoutMs);
			const signal =
				options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
			await runtime.#refresh({ allowNetwork: options.allowModelNetwork ?? false, signal });
		}
		if (!(options.refreshOnCreate ?? options.allowModelNetwork)) {
			await Promise.all(
				runtime.#catalogProviderIds().map(async (id) => {
					const key = runtime.#config.providers.get(id)?.apiKey;
					if (
						(key?.includes("$") && !key.startsWith("!")) ||
						(await hasAmbientCredential(id, (name) => runtime.#context.env(name)))
					)
						await runtime.checkAuth(id, { signal: options.signal });
				}),
			);
		}
		return runtime;
	}

	async credentialEnvironment(signal: AbortSignal = this.#shutdown.signal): Promise<string[]> {
		const factories = { ...builtinProviderFactories, ...Object.fromEntries(this.#factories) };
		const native = [...this.#extensions.values()].flatMap(({ native }) => (native ? [native] : []));
		const providers = new Set([...Object.keys(factories), ...this.getProviderIds()]);
		const discovered = await providerAuthEnvironment(
			[...Object.entries(factories).map(([id, create]) => this.#builtins.get(id) ?? create()), ...native],
			signal,
		);
		return [
			...new Set([
				...[...providers].flatMap(credentialNames),
				...discovered,
				...(this.#config.credentialEnvironment ?? []),
				...[...this.#extensions.values()].flatMap(({ config }) =>
					config ? providerCredentialEnvironment(config) : [],
				),
			]),
		];
	}

	getProviderIds(): readonly string[] {
		return [
			...new Set([
				...this.#factories.keys(),
				...this.#config.providers.keys(),
				...(this.#config.deferred?.keys() ?? []),
				...this.#extensions.keys(),
				...this.#virtual.keys(),
			]),
		];
	}

	#inScope(id: string): boolean {
		return this.#selectedProvider === undefined || id.toLowerCase() === this.#selectedProvider;
	}

	#catalogProviderIds(): readonly string[] {
		return this.getProviderIds().filter((id) => this.#inScope(id));
	}

	#userProvider(id: string) {
		const { providers, deferred } = this.#config;
		if (deferred?.has(id)) {
			const provider = validateModelProvider(id, deferred.get(id), this.#factories.has(id));
			providers.set(id, provider);
			deferred.delete(id);
		}
		return providers.get(id);
	}

	getProviders(): readonly Provider[] {
		const config = this.#config;
		const providers = this.#catalogProviderIds().flatMap((id) => this.getProvider(id) ?? []);
		return this.#config === config ? providers : this.getProviders();
	}

	getProvider(id: string): Provider | undefined {
		const existing = this.#composed.get(id);
		if (existing) return existing.provider;
		let composition: Composition | undefined;
		try {
			const extension = this.#extensions.get(id);
			composition = extension ? this.#prepareExtension(id, extension) : this.#compose(id);
			if (!extension && this.#config.providers.get(id)?.models?.length) composition?.validate();
			if (extension) this.#checkPhysicalConflicts(id, composition);
		} catch (error) {
			if (!(error instanceof InvalidUserModel) || !this.#inScope(id)) throw error;
			const { providers, error: previous } = this.#config;
			const problem = previous
				? `${previous}\n${error.message}`
				: `Invalid models.json (${this.#path}): ${error.message}`;
			this.#config = {
				...this.#config,
				providers: new Map([...providers].filter(([provider]) => provider !== id)),
				error: problem,
			};
			this.#publish(id, undefined);
			composition = this.#compose(id);
		}
		if (composition) this.#publish(id, composition);
		return composition?.provider;
	}

	#compose(id: string, extension = this.#extensions.get(id)): Composition | undefined {
		const user = this.#userProvider(id);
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
			this.#values,
			extension?.native !== undefined,
		);
		composition.setOAuth(this.#oauth.get(id));
		return composition;
	}

	#publish(id: string, composition: Composition | undefined): void {
		this.#catalog = undefined;
		this.#availability.delete(id);
		this.#authChecks.delete(id);
		if (composition) {
			this.#composed.set(id, composition);
			this.#models.setProvider(composition.provider);
		} else {
			this.#composed.delete(id);
			this.#models.deleteProvider(id);
		}
	}

	#getVirtual(id: string): Model<Api>[] {
		const entries = this.#virtual.get(id);
		if (!entries) return [];
		const physicalIds = new Set(this.#models.getAllModels(id).map(({ id }) => id));
		return Array.from(entries.values(), ({ model }) => model).filter((model) => !physicalIds.has(model.id));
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
		const catalog = this.#catalogProviderIds().flatMap((provider) => this.getAllModels(provider));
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
		let models: readonly AnyModel[] = [];
		if (check) {
			models = this.#models.getAllModels(id);
			if (provider.filterAllModels || provider.filterModels) {
				const credential = await this.#credentials.credentials.read(id, options);
				if (provider.filterAllModels) models = provider.filterAllModels(models, credential);
				else if (provider.filterModels) {
					const allowed = new Set(provider.filterModels(provider.getModels(), credential).map((model) => model.id));
					models = models.filter((model) => !isModelType(model, "chat") || allowed.has(model.id));
				}
			}
		}
		if (this.#composed.get(id)?.provider === provider) {
			this.#authChecks.set(id, check);
			this.#availability.set(id, models);
		}
		return check;
	};

	getAllAvailable: Runtime["getAllAvailable"] = async (id, options) => {
		const ids = id === undefined ? this.#catalogProviderIds() : [id];
		return (
			await Promise.all(
				ids.map(async (provider) => {
					await this.checkAuth(provider, options);
					return [...(this.#availability.get(provider) ?? []), ...this.#getVirtual(provider)];
				}),
			)
		).flat();
	};

	getAvailable: Runtime["getAvailable"] = (id, options) => this.getAvailableOfType("chat", id, options);
	getAvailableOfType: Runtime["getAvailableOfType"] = async (type, id, options) =>
		(await this.getAllAvailable(id, options)).filter((model) => isModelType(model, type));

	getAvailableSnapshot: Runtime["getAvailableSnapshot"] = () =>
		this.#catalogProviderIds().flatMap((id) => {
			const snapshot = this.#availability.get(id);
			const models = snapshot ?? (this.getProviderAuthStatus(id).configured ? this.getModels(id) : []);
			return [
				...models.filter((model) => isModelType(model, "chat")).filter((model) => model.api !== VIRTUAL_MODEL_API),
				...this.#getVirtual(id),
			];
		});

	getError(): string | undefined {
		return this.#config.error;
	}

	getProviderAuthStatus(id: string): AuthStatus {
		const checked = this.#authChecks.has(id);
		const check = this.#authChecks.get(id);
		const key = this.#extensions.get(id)?.config?.apiKey ?? this.#config.providers.get(id)?.apiKey;
		const stored = this.#stored.get(id);
		if (this.#credentials.keys.has(id)) return { configured: true, source: "runtime" };
		if (stored)
			return {
				configured: checked ? !!check : !!this.getProvider(id)?.auth[stored === "oauth" ? "oauth" : "apiKey"],
				source: "stored",
				label: check?.source,
			};
		if (check?.source === "configured API key" || (!checked && key && (key.startsWith("!") || !key.includes("$")))) {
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
		return (
			!this.#credentials.keys.has(id) &&
			(this.#authChecks.has(id)
				? this.#authChecks.get(id)?.type === "oauth"
				: this.#stored.get(id) === "oauth" && this.getProvider(id)?.auth.oauth !== undefined)
		);
	}
	isUsingSubscription(id: string): boolean {
		if (this.isUsingOAuth(id)) return this.getProvider(id)?.auth.oauth?.isSubscription === true;
		return apiKeySubscriptionProviders.has(id) && this.hasConfiguredAuth(id);
	}

	getCompatibilityRequestConfig(model: Model<Api>): ReturnType<Runtime["getCompatibilityRequestConfig"]> {
		const provider = this.getProvider(model.provider);
		const user = this.#config.providers.get(model.provider);
		const extension = this.#extensions.get(model.provider)?.config;
		return {
			headers: { ...provider?.headers, ...model.headers },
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
		const headers = await resolveHeaders(
			raw,
			withEnvironment(this.#context, options?.env),
			this.#values,
			options?.signal,
		);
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
		this.#shutdown.signal.throwIfAborted();
		options?.signal?.throwIfAborted();
		this.#credentials.keys.set(id, apiKey);
		await this.getAllAvailable(id, options);
	};

	removeRuntimeApiKey: Runtime["removeRuntimeApiKey"] = async (id, options) => {
		this.#shutdown.signal.throwIfAborted();
		options?.signal?.throwIfAborted();
		this.#credentials.keys.delete(id);
		await this.getAllAvailable(id, options);
	};

	async close(): Promise<void> {
		const credentials = this.#credentials.close();
		this.#shutdown.abort(new Error("Model runtime is closed"));
		await Promise.all([credentials, this.#refreshQueue]);
	}

	listCredentials: Runtime["listCredentials"] = (options) => this.#credentials.credentials.list(options);

	streamSimple(model: Model<Api>, context: Parameters<Runtime["streamSimple"]>[1], options?: StreamOptions) {
		return dispatchStream(
			this.#resolveRoute,
			async (physical, transcript, request, mode) => {
				const prepared = await this.#requestModel(physical, request);
				return mode === "api"
					? this.#models.stream(prepared, transcript, { ...request })
					: this.#models.streamSimple(prepared, transcript, {
							...request,
							toolChoice: simpleToolChoice(request.toolChoice),
						});
			},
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
		this.#shutdown.signal.throwIfAborted();
		this.getProvider(id);
		const type = typeof input === "string" ? input : "oauth";
		const callbacks = typeof input === "string" ? interaction : loginInteraction(input);
		if (!callbacks) throw new Error("Login requires interaction callbacks");
		const credential = await this.#models.login(id, type, callbacks, options);
		this.#stored.set(id, credential.type);
		this.#setOAuth(id, credential.type === "oauth" ? credential : undefined);
		// A provider whose server lists its models (Ollama, LM Studio, a custom server) shows them right after login.
		if (this.#options.allowModelNetwork)
			await this.#refresh({
				providers: [id],
				allowNetwork: true,
				signal: AbortSignal.timeout(this.#options.modelRefreshTimeoutMs ?? LOGIN_REFRESH_TIMEOUT_MS),
			});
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
		const shutdown = this.#shutdown.signal;
		const signal = options?.signal ? AbortSignal.any([options.signal, shutdown]) : shutdown;
		const aborted = () => ({ aborted: true, errors: new Map<string, Error>() });
		if (signal.aborted) return Promise.resolve(aborted());
		const refresh = this.#refreshQueue.then(async () => {
			if (signal.aborted) return aborted();
			const config = await loadModelConfig(this.#path, (id) => this.#factories.has(id), this.#selectedProvider);
			if (signal.aborted) return aborted();
			this.#values.invalidate();
			const previous = this.#config;
			this.#config = config;
			this.#catalog = undefined;
			for (const id of [...this.#composed.keys()]) {
				const before = previous.providers.get(id) ?? previous.deferred?.get(id);
				const after = config.providers.get(id) ?? config.deferred?.get(id);
				if (JSON.stringify(before) === JSON.stringify(after)) continue;
				this.#publish(id, undefined);
				if (this.#inScope(id)) this.getProvider(id);
			}
			return this.#refresh({ ...options, signal });
		});
		this.#refreshQueue = refresh.catch(() => undefined);
		return refresh;
	}

	async #refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
		const shutdown = this.#shutdown.signal;
		const signal = options?.signal ? AbortSignal.any([options.signal, shutdown]) : shutdown;
		const aborted = () => ({ aborted: true, errors: new Map<string, Error>() });
		if (signal.aborted) return Promise.resolve(aborted());
		const ids = options?.providers ?? this.#catalogProviderIds();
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
		this.#register(provider, { config: merged });
	}

	registerNativeProvider(provider: Provider): void {
		this.#register(provider.id, { native: provider });
	}

	/** Validate a factory's proposed registrations against its prospective catalog without publishing them. */
	validateExtensionRegistrations(
		providers: ReadonlyMap<string, Provider | ProviderConfigInput>,
		virtual: readonly VirtualModelDefinition[],
		winners: ReadonlyMap<string, Provider | ProviderConfigInput>,
	): void {
		const providerFor = (id: string, provider: Provider | ProviderConfigInput) =>
			this.#prepareExtension(id, "id" in provider ? { native: provider } : { config: provider })?.provider;

		const prospective = new Map<string, Provider | undefined>();
		for (const [id, provider] of providers) {
			if (!this.#inScope(id)) continue;
			const candidate = providerFor(id, provider);
			if (winners.get(id) === provider) prospective.set(id, candidate);
		}
		for (const definition of virtual) {
			const { provider: id, id: model } = definition;
			if (!id.trim() || !model.trim() || typeof definition.route !== "function") {
				throw new Error("registerVirtualModel requires a provider, id and route");
			}
			if (!this.#inScope(id)) continue;
			if (!prospective.has(id)) {
				const winner = winners.get(id);
				prospective.set(id, winner ? providerFor(id, winner) : (this.#composed.get(id) ?? this.#compose(id))?.provider);
			}
			const provider = prospective.get(id);
			if ((provider?.getAllModels?.() ?? provider?.getModels())?.some((entry) => entry.id === model)) {
				throw new Error(`Virtual model "${id}/${model}" conflicts with a physical model`);
			}
		}
	}

	#prepareExtension(id: string, extension: ExtensionProvider): Composition | undefined {
		if (!id.trim()) throw new Error("Provider id must not be empty");
		const config = extension.config;
		if (config?.streamSimple !== undefined) {
			if (typeof config.streamSimple !== "function")
				throw new Error(`Provider "${id}" requires a streamSimple function`);
			if (typeof config.api !== "string" || !config.api.trim())
				throw new Error(`Provider "${id}" requires api when registering streamSimple`);
		}
		const composition = this.#compose(id, extension);
		composition?.validate();
		return composition;
	}

	#checkPhysicalConflicts(id: string, composition: Composition | undefined): void {
		const provider = composition?.provider;
		if (!this.#virtual.has(id)) return;
		for (const model of provider?.getAllModels?.() ?? provider?.getModels() ?? []) {
			if (this.#virtual.get(id)?.has(model.id))
				throw new Error(`Physical model "${id}/${model.id}" conflicts with a virtual model`);
		}
	}

	#register(id: string, extension: ExtensionProvider): void {
		const composition = this.#inScope(id) || this.#composed.has(id) ? this.#prepareExtension(id, extension) : undefined;
		this.#checkPhysicalConflicts(id, composition);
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
		if ((this.#inScope(provider) || this.#composed.has(provider)) && this.#hasPhysicalId(provider, id))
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

	#hasPhysicalId(provider: string, id: string): boolean {
		this.getProvider(provider);
		return this.#models.getAllModels(provider).some((model) => model.id === id);
	}

	#resolveRoute: ResolveRoute = async (model, messages, options) => {
		const thinkingLevel = effectiveThinkingLevel(model, { explicit: options.thinkingLevel });
		if (model.api !== VIRTUAL_MODEL_API) return { model, thinkingLevel };
		const entry = this.#virtual.get(model.provider)?.get(model.id);
		if (!entry || this.#hasPhysicalId(model.provider, model.id))
			throw new Error(`Unknown virtual model "${model.provider}/${model.id}"`);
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
		// An explicit undefined is the first request on a branch. Standalone callers still use their own state.
		const scoped = Object.hasOwn(options, "state");
		const route = await entry.definition.route({
			...options,
			state: scoped ? options.state : entry.state,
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
		if (!scoped && route.state !== undefined) entry.state = route.state;
		return {
			model: physical,
			thinkingLevel: effectiveThinkingLevel(physical, { explicit: route.thinkingLevel }),
			state: route.state,
		};
	};
}
