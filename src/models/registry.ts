import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime as RuntimeImplementation } from "./runtime.ts";
import { VIRTUAL_MODEL_API } from "./stream.ts";
import type { ModelRuntime, ProviderConfigInput, ModelRegistry as Registry } from "./types.ts";

type RegistryRuntime = ModelRuntime & Partial<Pick<RuntimeImplementation, "resolveCompatibilityRequestConfig">>;

export class ModelRegistry implements Registry {
	readonly #runtime: RegistryRuntime;

	constructor(runtime: RegistryRuntime) {
		this.#runtime = runtime;
	}

	refresh: Registry["refresh"] = (options) => this.#runtime.refresh(options);
	getError: Registry["getError"] = () => this.#runtime.getError();
	getAll: Registry["getAll"] = () => [...this.#runtime.getModels()];
	getAvailable: Registry["getAvailable"] = () => [...this.#runtime.getAvailableSnapshot()];
	find: Registry["find"] = (provider, id) => this.#runtime.getModel(provider, id);
	getModelsOfType: Registry["getModelsOfType"] = (type, provider) => this.#runtime.getModelsOfType(type, provider);
	getAvailableOfType: Registry["getAvailableOfType"] = (type, provider, options) =>
		this.#runtime.getAvailableOfType(type, provider, options);
	findOfType: Registry["findOfType"] = (type, provider, id) => this.#runtime.getModelOfType(type, provider, id);
	getModelOfType: Registry["getModelOfType"] = this.findOfType;
	getProvider: Registry["getProvider"] = (provider) => this.#runtime.getProvider(provider);
	getProviderDisplayName: Registry["getProviderDisplayName"] = (provider) =>
		this.getProvider(provider)?.name ?? provider;
	getProviderAuth: Registry["getProviderAuth"] = (provider) => this.#runtime.getAuth(provider);
	getApiKeyForProvider: Registry["getApiKeyForProvider"] = async (provider) =>
		(await this.getProviderAuth(provider))?.auth.apiKey;
	getProviderAuthStatus: Registry["getProviderAuthStatus"] = (provider) =>
		this.#runtime.getProviderAuthStatus(provider);
	hasConfiguredAuth: Registry["hasConfiguredAuth"] = (model) =>
		model.api === VIRTUAL_MODEL_API || this.#runtime.hasConfiguredAuth(model.provider);
	isUsingOAuth: Registry["isUsingOAuth"] = (model) => this.#runtime.isUsingOAuth(model.provider);

	getApiKeyAndHeaders: Registry["getApiKeyAndHeaders"] = async (model) => {
		try {
			const resolved = await this.#runtime.getAuth(model);
			if (resolved) return { ok: true, ...resolved.auth, env: resolved.env };
			const compatibility = this.#runtime.resolveCompatibilityRequestConfig
				? await this.#runtime.resolveCompatibilityRequestConfig(model)
				: this.#runtime.getCompatibilityRequestConfig(model);
			return compatibility.authHeader
				? { ok: false, error: `No API key found for "${model.provider}"` }
				: { ok: true, headers: compatibility.headers };
		} catch (error) {
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
			return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
		}
	};

	stream: Registry["stream"] = (model, context, options) =>
		this.#runtime.streamSimple(model, context, { ...options, streamMode: "api" });
	streamSimple: Registry["streamSimple"] = (model, context, options) =>
		this.#runtime.streamSimple(model, context, options);
	complete: Registry["complete"] = (model, context, options) => this.stream(model, context, options).result();
	classify: Registry["classify"] = (model, context, options) => this.#runtime.classify(model, context, options);
	generateImages: Registry["generateImages"] = (model, context, options) =>
		this.#runtime.generateImages(model, context, options);

	registerProvider(provider: Provider): void;
	registerProvider(provider: string, config: ProviderConfigInput): void;
	registerProvider(provider: Provider | string, config?: ProviderConfigInput): void {
		if (typeof provider === "string") {
			if (!config) throw new Error(`Provider "${provider}" requires a configuration`);
			this.#runtime.registerProvider(provider, config);
		} else {
			this.#runtime.registerNativeProvider(provider);
		}
	}

	unregisterProvider: Registry["unregisterProvider"] = (provider) => this.#runtime.unregisterProvider(provider);
	registerVirtualModel: Registry["registerVirtualModel"] = (definition) =>
		this.#runtime.registerVirtualModel(definition);
	unregisterVirtualModel: Registry["unregisterVirtualModel"] = (provider, id) =>
		this.#runtime.unregisterVirtualModel(provider, id);
	getRegisteredProviderConfig: Registry["getRegisteredProviderConfig"] = (provider) =>
		this.#runtime.getRegisteredProviderConfig(provider);
	getRegisteredNativeProvider: Registry["getRegisteredNativeProvider"] = (provider) =>
		this.#runtime.getRegisteredNativeProvider(provider);
	getRegisteredProviderIds: Registry["getRegisteredProviderIds"] = () => this.#runtime.getRegisteredProviderIds();
}
