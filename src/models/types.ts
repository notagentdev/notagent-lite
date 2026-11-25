import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
	AnyModel,
	Api,
	AssistantImages,
	AssistantMessage,
	AssistantMessageEventStream,
	AuthCheck,
	AuthInteraction,
	AuthOperationOptions,
	AuthResult,
	AuthType,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	Context,
	Credential,
	CredentialInfo,
	CredentialStore,
	DeferredHandle,
	ImageApi,
	ImageModel,
	ImagesContext,
	LoginOptions,
	Message,
	Model,
	ModelsApiStreamOptions,
	ModelsClassifierOptions,
	ModelsDeferredCancelOptions,
	ModelsDeferredFetchOptions,
	ModelsImagesOptions,
	ModelsRefreshOptions,
	ModelsRefreshResult,
	ModelsSimpleStreamOptions,
	ModelsStore,
	ModelThinkingLevel,
	ModelType,
	ModelTypeMap,
	OAuthCredentials,
	OAuthLoginCallbacks,
	Provider,
	ProviderClassifier,
	ProviderHeaders,
	ProviderImages,
	RefreshModelsContext,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ProviderCompat } from "@earendil-works/pi-ai/providers/compat-schema";
import type {
	ModelCost,
	ModelInputLimits,
	ModelInputModality,
	ModelPromptCache,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai/providers/model-schema";

export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: ProviderHeaders;
			baseUrl?: string;
			env?: Record<string, string>;
	  }
	| { ok: false; error: string };

/**
 * Synchronous compatibility facade exposed to extensions.
 * Coding-agent internals use ModelRuntime directly.
 */
export interface ModelRegistry {
	/** Reload models.json asynchronously. Await before making synchronous registry reads. */
	refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;

	getError(): string | undefined;

	getAll(): Model<Api>[];

	getAvailable(): Model<Api>[];

	find(provider: string, modelId: string): Model<Api> | undefined;

	/** Find a model of a non-chat type, e.g. `findOfType("classifier", "typesafe", "jev-latest")`. */
	findOfType<TType extends ModelType>(type: TType, provider: string, modelId: string): ModelTypeMap[TType] | undefined;

	hasConfiguredAuth(model: Model<Api>): boolean;

	getApiKeyAndHeaders(model: Model<Api>): Promise<ResolvedRequestAuth>;

	getProviderAuthStatus(provider: string): AuthStatus;

	getProvider(provider: string): Provider | undefined;

	/** Stream through the configured provider with request-time authentication. */
	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream;

	/** Stream with provider-neutral options and request-time authentication. */
	streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream;

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage>;

	/** Every known model of a type (chat, image, classifier), optionally for one provider. */
	getModelsOfType<TType extends ModelType>(type: TType, provider?: string): readonly ModelTypeMap[TType][];

	/** Models of a type whose provider has working credentials. */
	getAvailableOfType<TType extends ModelType>(
		type: TType,
		provider?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]>;

	getModelOfType<TType extends ModelType>(
		type: TType,
		provider: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined;

	/** Classify structured state with request-time authentication. Never rejects. */
	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult>;

	/** Generate images with request-time authentication. Never rejects. */
	generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages>;

	getProviderDisplayName(provider: string): string;

	getProviderAuth(provider: string): Promise<AuthResult | undefined>;

	getApiKeyForProvider(provider: string): Promise<string | undefined>;

	isUsingOAuth(model: Model<Api>): boolean;

	registerProvider(provider: Provider): void;

	registerProvider(providerName: string, config: ProviderConfigInput): void;

	unregisterProvider(providerName: string): void;

	registerVirtualModel(definition: VirtualModelDefinition): void;

	unregisterVirtualModel(providerName: string, id: string): void;

	getRegisteredProviderConfig(providerName: string): ProviderConfigInput | undefined;

	getRegisteredNativeProvider(providerName: string): Provider | undefined;

	getRegisteredProviderIds(): readonly string[];
}

export interface ExtensionOAuthConfig {
	name: string;
	/** Whether access through this auth method is backed by a provider subscription. */
	isSubscription?: boolean;
	/** @deprecated Retained for extension source compatibility; ignored by canonical auth flows. */
	usesCallbackServer?: boolean;
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
	refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
	getApiKey(credentials: OAuthCredentials): string;
	modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
}

interface ProviderModelConfigBase {
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	input: ("text" | "image")[];
	inputLimits?: AnyModel["inputLimits"];
	cost: AnyModel["cost"];
	headers?: Record<string, string>;
}

export interface ProviderChatModelConfig extends ProviderModelConfigBase {
	type?: "chat";
	api?: Api;
	reasoning: boolean;
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
	promptCache?: Model<Api>["promptCache"];
	contextWindow: number;
	maxTokens: number;
	samplingParams?: Model<Api>["samplingParams"];
	samplingParamsByThinkingLevel?: Model<Api>["samplingParamsByThinkingLevel"];
	compat?: Model<Api>["compat"];
}

export interface ProviderImageModelConfig extends ProviderModelConfigBase {
	type: "image";
	api?: ImageApi;
	output: ("text" | "image")[];
}

export interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
	type: "classifier";
	api?: ClassifierApi;
	contextWindow: number;
	compat?: ClassifierModel<ClassifierApi>["compat"];
}

export type ProviderModelConfig = ProviderChatModelConfig | ProviderImageModelConfig | ProviderClassifierModelConfig;

/** Input type for the extension registerProvider API. */
export interface ProviderConfigInput {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	images?: Partial<Record<ImageApi, ProviderImages>>;
	classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
	headers?: Record<string, string>;
	authHeader?: boolean;
	oauth?: ExtensionOAuthConfig;
	models?: ProviderModelConfig[];
	refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
}

/** Whether and how a provider has auth. `configured: false` with `source: "stored"` is a stored credential that does not resolve. */
export type AuthStatus = {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
	label?: string;
};

export interface CompatibilityRequestConfig {
	headers?: ProviderHeaders;
	authHeader: boolean;
}

/** Data of a `pi.virtual-model-state` custom entry. */
export interface VirtualModelStateData<TState = unknown> {
	provider: string;
	modelId: string;
	state: TState;
}

/**
 * Why a request is being routed.
 * - `user`: first request after a message the user wrote (prompt, steering, or follow-up)
 * - `continuation`: any other request in the agent loop, e.g. after tool results or extension messages
 * - `retry`: automatic retry after a failed request, including after compaction for a context overflow
 * - `direct`: a request outside the agent loop, e.g. a compaction summary or an extension call
 */
export type ModelRouteReason = "user" | "continuation" | "retry" | "direct";

export interface ModelRouteRequest<TState = unknown> {
	/** The selected virtual model. */
	model: Model<Api>;
	/** The selected thinking level. Its meaning is up to the router. */
	thinkingLevel: ModelThinkingLevel;
	reason: ModelRouteReason;
	/** Physical model and thinking level of the latest successful response in `messages`. */
	previous?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel };
	/**
	 * For `retry`: the failed request, which `messages` no longer contains. `message` carries its
	 * `stopReason` and `errorMessage`. Absent when the router itself failed.
	 */
	failed?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel; message: AssistantMessage };
	/** Router state last returned on this session branch. Undefined before the first state and for `direct` requests. */
	state?: TState;
	/** Conversation for this request, including system messages. */
	messages: readonly Message[];
	signal?: AbortSignal;
}

/** Physical model and thinking level for one request. */
export interface ModelRoute<TState = unknown> {
	model: Model<Api>;
	thinkingLevel: ModelThinkingLevel;
	/**
	 * New router state, stored on the session branch unless it is `request.state` itself. Return
	 * `request.state` or undefined to keep the current state. Must be JSON-serializable. Ignored for
	 * `direct` requests.
	 */
	state?: TState;
}

export interface VirtualModelDefinition<TState = unknown> {
	/** Provider the virtual model is listed under. May be a provider with physical models. */
	provider: string;
	/** Model id. Must not be the id of a physical model of `provider`. */
	id: string;
	name: string;
	/** Thinking levels offered for selection. Defaults to `["off"]`. */
	thinkingLevels?: readonly ModelThinkingLevel[];
	/**
	 * Limits shown before the first response. Afterwards, Pi uses the limits of the physical model
	 * that answered. Unset limits are unknown (0).
	 */
	contextWindow?: number;
	maxTokens?: number;
	/** Input types accepted for selection. Defaults to text and images; routed models without image support get placeholders. */
	input?: ("text" | "image")[];
	/** Pick the physical model, which must have credentials, and thinking level for one request. */
	route(request: ModelRouteRequest<TState>): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}

export interface ScopedModel {
	model: Model<Api>;
	/** Thinking level if explicitly specified in pattern (e.g., "model:high"), undefined otherwise */
	thinkingLevel?: ThinkingLevel;
}

export interface ModelReferenceRequest {
	/** Bare model id or `provider/id`, optionally followed by `:<thinking>`. */
	text: string;
	/** Only consider models from this provider. */
	provider?: string;
	/**
	 * A trailing `:<suffix>` is only considered when the full text matches no model, since ids such as
	 * OpenRouter's `qwen/qwen3-coder:exacto` contain colons.
	 * - `none`: the suffix stays part of the id
	 * - `strict`: a valid thinking level is parsed; any other suffix stays part of the id
	 * - `lenient`: like `strict`, but an invalid suffix is dropped with a warning
	 */
	thinkingSuffix: "none" | "strict" | "lenient";
	/** Match id and name substrings when no exact match exists. */
	fuzzy: boolean;
}

export type ModelReferenceResult =
	| { status: "resolved"; model: Model<Api>; thinkingLevel?: ThinkingLevel; warning?: string }
	| {
			status: "ambiguous";
			candidates: Model<Api>[];
			usableCount: number;
			thinkingLevel?: ThinkingLevel;
			warning?: string;
	  }
	| {
			status: "not-found";
			/** Set when a provider is explicit or named by a `provider/` prefix, for building a custom model id. */
			target?: ModelReferenceTarget;
	  };

export interface ModelReferenceTarget {
	provider: string;
	providerModels: [Model<Api>, ...Model<Api>[]];
	/** Text after the provider prefix as typed, including any `:<suffix>`. */
	modelText: string;
	/** `modelText` without a valid thinking suffix (unless `thinkingSuffix` is `none`). */
	modelId: string;
	thinkingLevel?: ThinkingLevel;
}

export interface ModelScopeDiagnostic {
	type: "warning";
	code: "no-match" | "invalid-thinking-level" | "ambiguous";
	message: string;
	pattern: string;
}

export interface ResolveModelScopeResult {
	scopedModels: ScopedModel[];
	diagnostics: ModelScopeDiagnostic[];
}

export interface ResolveCliModelResult {
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
	/**
	 * Error message suitable for CLI display.
	 * When set, model will be undefined.
	 */
	error: string | undefined;
}

export interface InitialModelResult {
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel;
	fallbackMessage: string | undefined;
}

export interface CreateModelRuntimeOptions {
	/** Injected credential store. Defaults to an in-memory store. */
	credentials?: CredentialStore;
	/** Directory containing models.json when modelsPath is omitted. */
	agentDir?: string;
	/** Explicit models.json path. Null disables loading user models. */
	modelsPath?: string | null;
	/** Injected catalog store. */
	modelsStore?: ModelsStore;
	/** Allow create() to refresh model catalogs over the network. Defaults to false. */
	allowModelNetwork?: boolean;
	/** Timeout for the create-time model refresh. */
	modelRefreshTimeoutMs?: number;
	/** Optional caller cancellation for initial cache restoration and availability checks. */
	signal?: AbortSignal;
	/** Refresh catalogs and availability at startup. Defaults to the value of allowModelNetwork. */
	refreshOnCreate?: boolean;
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
	apiKey?: string;
	env?: Record<string, string>;
	/** Require this much remaining OAuth-token validity; defaults to five minutes. */
	minOAuthValidityMs?: number;
}

export type CredentialSynchronizationOperation = "login" | "logout" | "setRuntimeApiKey" | "removeRuntimeApiKey";

/** Configured pi-ai Models collection used by coding-agent and SDK consumers. */
export interface ModelRuntime {
	getProviders(): readonly Provider[];

	getProvider(providerId: string): Provider | undefined;

	getModels(providerId?: string): readonly Model<Api>[];

	getModel(providerId: string, modelId: string): Model<Api> | undefined;

	getModelsOfType<TType extends ModelType>(type: TType, providerId?: string): readonly ModelTypeMap[TType][];

	getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined;

	getAllModels(providerId?: string): readonly AnyModel[];

	getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]>;

	getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]>;

	checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined>;

	getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]>;

	getAvailableSnapshot(): readonly Model<Api>[];

	getError(): string | undefined;

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined;

	getRegisteredProviderIds(): readonly string[];

	getRegisteredNativeProvider(providerId: string): Provider | undefined;

	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): CompatibilityRequestConfig;

	isUsingOAuth(providerId: string): boolean;

	isUsingSubscription(providerId: string): boolean;

	hasConfiguredAuth(providerId: string): boolean;

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;

	getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;

	setRuntimeApiKey(providerId: string, apiKey: string, options?: AuthOperationOptions): Promise<void>;

	removeRuntimeApiKey(providerId: string, options?: AuthOperationOptions): Promise<void>;

	/**
	 * Wait until credential writes already in progress finish, such as an OAuth refresh started by a
	 * background catalog refresh. Call before the process exits so a rotated token is not lost.
	 */
	settleCredentialWrites(): Promise<void>;

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]>;

	getProviderAuthStatus(providerId: string): AuthStatus;

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream;

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage>;

	streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream;

	completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage>;

	streamDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): AssistantMessageEventStream;

	fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage>;

	cancelDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredCancelOptions): Promise<void>;

	generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages>;

	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult>;

	login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential>;

	logout(providerId: string, options?: AuthOperationOptions): Promise<void>;

	refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;

	registerNativeProvider(provider: Provider): void;

	registerProvider(providerId: string, config: ProviderConfigInput): void;

	unregisterProvider(providerId: string): void;

	/**
	 * Register a virtual model under `definition.provider`, which may also list physical models or
	 * several virtual models. Re-registering the same provider and id replaces the virtual model.
	 * Throws when the id belongs to a physical model of that provider.
	 */
	registerVirtualModel(definition: VirtualModelDefinition): void;

	unregisterVirtualModel(providerId: string, id: string): void;

	/**
	 * Ask a virtual model's router for the model and thinking level of one request. The router must
	 * return a physical catalog model whose provider has credentials; the thinking level is clamped
	 * to that model. Throws when routing fails.
	 *
	 * `previous` reports the latest successful response in `messages`. A retry passes the failed
	 * response as `options.failed`; `messages` no longer contains it. `options.state` is the router
	 * state stored by the caller, which also stores the returned state.
	 */
	resolveModel(
		model: Model<Api>,
		messages: readonly Message[],
		options: {
			reason: ModelRouteReason;
			thinkingLevel: ModelThinkingLevel;
			signal?: AbortSignal;
			failed?: AssistantMessage;
			state?: unknown;
		},
	): Promise<ModelRoute>;

	/** A catalog chat model that is not virtual. */
	getPhysicalModel(providerId: string, modelId: string): Model<Api> | undefined;
}

type SamplingParams = Record<string, unknown>;

/** samplingParams per thinking level, merged over samplingParams. */
type SamplingParamsByThinkingLevel = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", SamplingParams>
>;

export type ModelsJsonModel = {
	/** Model ID sent to the API. */
	id: string;
	/** Display name, also matched by --model patterns. */
	name?: string;
	/** Overrides the provider api. */
	api?: string;
	/** Overrides the provider baseUrl. */
	baseUrl?: string;
	/** Whether the model supports thinking. */
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input?: ModelInputModality[];
	inputLimits?: ModelInputLimits;
	cost?: ModelCost;
	promptCache?: ModelPromptCache;
	/** Context window in tokens. */
	contextWindow?: number;
	/** Maximum output tokens. */
	maxTokens?: number;
	/** Fields merged into every request body. Applies only to OpenAI-compatible APIs. */
	samplingParams?: SamplingParams;
	samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
	/** Request headers. Values resolve like apiKey. */
	headers?: Record<string, string>;
	compat?: ProviderCompat;
};

export type ModelsJsonModelOverride = Omit<ModelsJsonModel, "id" | "api" | "baseUrl" | "cost"> & {
	cost?: Partial<ModelCost>;
};

export type ModelsJsonProvider = {
	/** Display name. */
	name?: string;
	/** API base URL. Also applies to the provider's built-in models. */
	baseUrl?: string;
	/** Literal key, "$NAME" environment interpolation, or "!command" output. */
	apiKey?: string;
	/** API for the provider's models, e.g. "openai-completions" or "anthropic-messages". */
	api?: string;
	/** OAuth login flow. Requires baseUrl. */
	oauth?: "radius";
	/** Request headers. Values resolve like apiKey. */
	headers?: Record<string, string>;
	compat?: ProviderCompat;
	/** Whether to send the resolved API key as Authorization: Bearer. */
	authHeader?: boolean;
	models?: ModelsJsonModel[];
	modelOverrides?: Record<string, ModelsJsonModelOverride>;
};
