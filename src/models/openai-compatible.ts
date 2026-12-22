/**
 * Providers for servers that speak the OpenAI completions API: the two common local runtimes, Ollama and LM Studio,
 * plus one instance whose address the user names at login (`custom`). Ported from notagent
 * (`crates/notagent-ai/src/providers/openai_compatible.rs`).
 *
 * Their catalog cannot be shipped: which models exist depends on what the user pulled or loaded, so every provider
 * asks its server, and a server that is not running offers nothing. They differ only in where the address comes
 * from. The local runtimes listen on a documented port (a models.json `baseUrl` override moves them); a custom
 * instance's address is asked for at login and travels with the credential, so `/logout` removes both.
 */

import { type Credential, createProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/** A running server answers on loopback in milliseconds, so a short deadline tells "not started" from "busy". */
const LOOPBACK_LIST_TIMEOUT_MS = 2_000;
/** A custom instance may cross a network, where the loopback deadline would report healthy servers as absent. */
const REMOTE_LIST_TIMEOUT_MS = 10_000;
/** Stands in for a key where the server ignores it; OpenAI clients refuse to build a request without one. */
const PLACEHOLDER_KEY = "local";
/**
 * The window assumed when the server does not report one. Deliberately small: a local runtime is bound by the
 * machine's memory, and a window assumed too large defers compaction until the server already fails.
 */
const FALLBACK_CONTEXT_WINDOW = 32_768;
/** Where the credential keeps a custom instance's address. */
const BASE_URL_ENV = "baseUrl";

export const OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
export const LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

/** Where a provider's model list comes from: each runtime has a richer listing than the OpenAI one. */
type CatalogSource = "openai" | "lmstudio" | "ollama";

interface OpenAICompatibleConfig {
	id: string;
	name: string;
	/** The fixed address, or undefined when the user names it at login. */
	baseUrl?: string;
	/** Environment variable for a key when none is stored. */
	keyEnv: string;
	/** Environment variable for the address of a custom instance. */
	baseUrlEnv?: string;
	catalog: CatalogSource;
}

/** One model as a listing described it. */
export interface ListedModel {
	id: string;
	/** Undefined when the listing does not say. */
	contextWindow?: number;
	/** Undefined when the listing does not say, which counts as "can think": a missing level cannot be asked for. */
	reasoning?: boolean;
}

/** Whether an address stays on this machine, which decides whether a key is worth asking for. */
export function isLoopback(baseUrl: string): boolean {
	const rest = baseUrl.includes("://") ? baseUrl.slice(baseUrl.indexOf("://") + 3) : baseUrl;
	const authority = (rest.split(/[/?#]/, 1)[0] ?? "").split("@").at(-1) ?? "";
	let host = authority;
	if (authority.startsWith("[")) host = authority.slice(1).split("]", 1)[0] ?? "";
	else {
		const colon = authority.lastIndexOf(":");
		const port = authority.slice(colon + 1);
		// A trailing port goes only when the rest has no colon of its own: an unbracketed IPv6 host keeps all.
		if (colon >= 0 && /^\d+$/.test(port) && !authority.slice(0, colon).includes(":")) host = authority.slice(0, colon);
	}
	host = host.toLowerCase();
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

/**
 * A typed address as a base URL: adds a missing scheme, drops a trailing slash, and appends `/v1` to a bare
 * authority, since both runtimes document their address without it. A URL with a path is taken as given.
 */
export function normalizeBaseUrl(input: string): string | undefined {
	const trimmed = input.trim().replace(/\/+$/, "");
	if (!trimmed) return undefined;
	const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
	const path = withScheme.slice(withScheme.indexOf("://") + 3);
	return path.includes("/") ? withScheme : `${withScheme}/v1`;
}

/** The server root: `/api/v0/models` and `/api/tags` sit beside `/v1`, not under it. */
export function serverRoot(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

function storedKey(credential: Credential | undefined): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	const key = credential.key;
	return key && key !== PLACEHOLDER_KEY ? key : undefined;
}

function storedBaseUrl(credential: Credential | undefined): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	return credential.env?.[BASE_URL_ENV] || undefined;
}

/** What a GET returned, or why there is nothing to read. */
type Fetched = { kind: "body"; body: unknown } | { kind: "no-server" } | { kind: "no-route" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function timeoutFor(baseUrl: string): number {
	return isLoopback(baseUrl) ? LOOPBACK_LIST_TIMEOUT_MS : REMOTE_LIST_TIMEOUT_MS;
}

/** One request, with the failures a local server actually produces sorted out. */
async function fetchJson(
	config: OpenAICompatibleConfig,
	url: string,
	baseUrl: string,
	apiKey: string | undefined,
	signal: AbortSignal,
	body?: unknown,
): Promise<Fetched> {
	const headers: Record<string, string> = { Accept: "application/json" };
	// Both runtimes ignore a key until authentication is switched on; then they expect a bearer token.
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	if (body !== undefined) headers["Content-Type"] = "application/json";
	let response: Response;
	try {
		response = await fetch(url, {
			method: body === undefined ? "GET" : "POST",
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutFor(baseUrl))]),
		});
	} catch (error) {
		// A cancelled refresh has no answer and no fault to report.
		if (signal.aborted) return { kind: "no-route" };
		// A timeout is not absence: a server deep in a long generation can miss the deadline.
		if (error instanceof Error && error.name === "TimeoutError") throw new Error(`${config.name} at ${url}: timed out`);
		// Refused or unresolvable: no server here.
		return { kind: "no-server" };
	}
	const text = await response.text();
	if (response.status === 404) return { kind: "no-route" };
	if (!response.ok) throw new Error(`${config.name} model list at ${url}: HTTP ${response.status}`);
	try {
		return { kind: "body", body: JSON.parse(text) };
	} catch (error) {
		throw new Error(`${config.name} model list at ${url}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function dataEntries(body: unknown): Record<string, unknown>[] {
	const data = isRecord(body) ? body.data : undefined;
	if (!Array.isArray(data)) throw new Error('no "data" array');
	return data.filter(isRecord);
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** A `/v1/models` body: names only. */
export function modelsFromOpenAIListing(body: unknown): ListedModel[] {
	return dataEntries(body).flatMap((entry) => (typeof entry.id === "string" && entry.id ? [{ id: entry.id }] : []));
}

/** An `/api/v0/models` body: LM Studio's own listing, with kind, state and window. */
export function modelsFromLmStudioListing(body: unknown): ListedModel[] {
	return dataEntries(body).flatMap((entry): ListedModel[] => {
		if (typeof entry.id !== "string" || !entry.id) return [];
		// `llm` and `vlm` chat; `embeddings` does not. An unknown kind stays, a future chat kind must not vanish.
		if (entry.type === "embeddings") return [];
		// Only loaded models: a merely downloaded one is not what the user picked in LM Studio, and asking for it
		// loads it behind their back or fails. A build that reports no state keeps all.
		if (typeof entry.state === "string" && entry.state !== "loaded") return [];
		// The window given at load time is what the model accepts; the maximum is only what it could have had.
		const contextWindow = positive(entry.loaded_context_length) ?? positive(entry.max_context_length);
		return [{ id: entry.id, ...(contextWindow ? { contextWindow } : {}) }];
	});
}

/** An `/api/tags` or `/api/ps` body: the models an Ollama server holds, by name. */
export function namesFromOllamaTags(body: unknown): string[] {
	const models = isRecord(body) ? body.models : undefined;
	if (!Array.isArray(models)) throw new Error('no "models" array');
	return models.filter(isRecord).flatMap((entry) => {
		// `model` is the tag a request has to name; `name` is the same string where a build reports both.
		const name = typeof entry.model === "string" ? entry.model : entry.name;
		return typeof name === "string" && name ? [name] : [];
	});
}

/** What `/api/show` says about one Ollama model. */
export function ollamaDetailsFromShow(body: unknown): { chats: boolean; contextWindow?: number; reasoning?: boolean } {
	const record = isRecord(body) ? body : {};
	const capabilities = Array.isArray(record.capabilities)
		? record.capabilities.filter((entry): entry is string => typeof entry === "string")
		: [];
	// Keyed on the embedding capability: `completion` is reported for everything the server can run.
	const chats = !capabilities.includes("embedding");
	// `thinking` is the server's own verdict; a build without capabilities says nothing.
	const reasoning = capabilities.length > 0 ? capabilities.includes("thinking") : undefined;
	// The window is keyed by architecture (`llama.context_length`, `qwen3.context_length`).
	const info = isRecord(record.model_info) ? record.model_info : {};
	const key = Object.keys(info).find((name) => name.endsWith(".context_length"));
	const contextWindow = key ? positive(info[key]) : undefined;
	return { chats, ...(contextWindow ? { contextWindow } : {}), ...(reasoning === undefined ? {} : { reasoning }) };
}

/**
 * The pulled models narrowed to those `/api/ps` reports in memory, which is the model in use. Ollama unloads an idle
 * model after a few minutes and loads any pulled one on request, so with nothing loaded every pulled model stays.
 */
export function onlyLoadedOllamaModels(pulled: readonly string[], loaded: readonly string[]): string[] {
	return pulled.some((name) => loaded.includes(name)) ? pulled.filter((name) => loaded.includes(name)) : [...pulled];
}

/** An address that refuses the connection: on loopback a runtime nobody started (no models), else a fault. */
function absentServer(config: OpenAICompatibleConfig, baseUrl: string): ListedModel[] {
	if (isLoopback(baseUrl)) return [];
	throw new Error(`${config.name} is not reachable at ${baseUrl}`);
}

async function fetchOpenAIModels(
	config: OpenAICompatibleConfig,
	baseUrl: string,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<ListedModel[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const fetched = await fetchJson(config, url, baseUrl, apiKey, signal);
	if (fetched.kind === "no-server") return absentServer(config, baseUrl);
	if (fetched.kind === "no-route") return [];
	try {
		return modelsFromOpenAIListing(fetched.body);
	} catch (error) {
		throw new Error(`${config.name} model list at ${url}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** LM Studio's own listing, or undefined where an older build has none and the OpenAI listing has to answer. */
async function fetchLmStudioModels(
	config: OpenAICompatibleConfig,
	baseUrl: string,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<ListedModel[] | undefined> {
	const url = `${serverRoot(baseUrl)}/api/v0/models`;
	const fetched = await fetchJson(config, url, baseUrl, apiKey, signal);
	if (fetched.kind !== "body") return undefined;
	try {
		return modelsFromLmStudioListing(fetched.body);
	} catch (error) {
		throw new Error(`${config.name} model list at ${url}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Ollama's `/api/tags`, narrowed by `/api/ps`, then `/api/show` per model for what it can do and its window. A model
 * whose details cannot be read stays with the fallback window; only a reported embedder is dropped.
 */
async function fetchOllamaModels(
	config: OpenAICompatibleConfig,
	baseUrl: string,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<ListedModel[] | undefined> {
	const root = serverRoot(baseUrl);
	const url = `${root}/api/tags`;
	const tags = await fetchJson(config, url, baseUrl, apiKey, signal);
	if (tags.kind !== "body") return undefined;
	let pulled: string[];
	try {
		pulled = namesFromOllamaTags(tags.body);
	} catch (error) {
		throw new Error(`${config.name} model list at ${url}: ${error instanceof Error ? error.message : String(error)}`);
	}
	// A failed look at what is in memory narrows nothing rather than losing the pulled models.
	const running = await fetchJson(config, `${root}/api/ps`, baseUrl, apiKey, signal).catch(
		(): Fetched => ({ kind: "no-route" }),
	);
	let loaded: string[] = [];
	if (running.kind === "body") {
		try {
			loaded = namesFromOllamaTags(running.body);
		} catch {
			// An unreadable `/api/ps` narrows nothing, as above.
		}
	}
	const listed: ListedModel[] = [];
	for (const name of onlyLoadedOllamaModels(pulled, loaded)) {
		if (signal.aborted) break;
		const show = await fetchJson(config, `${root}/api/show`, baseUrl, apiKey, signal, { model: name }).catch(
			(): Fetched => ({ kind: "no-route" }),
		);
		if (show.kind !== "body") {
			listed.push({ id: name });
			continue;
		}
		const details = ollamaDetailsFromShow(show.body);
		if (!details.chats) continue;
		listed.push({
			id: name,
			...(details.contextWindow ? { contextWindow: details.contextWindow } : {}),
			...(details.reasoning === undefined ? {} : { reasoning: details.reasoning }),
		});
	}
	return listed;
}

/** `qwen3-coder:30b` reads as `Qwen3 Coder 30b` in a model picker. */
export function displayName(id: string): string {
	const words = id
		.split(/[-_/:.]/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1));
	return words.length ? words.join(" ") : id;
}

function buildModel(config: OpenAICompatibleConfig, baseUrl: string, listed: ListedModel): Model<"openai-completions"> {
	const window = listed.contextWindow ?? FALLBACK_CONTEXT_WINDOW;
	return {
		id: listed.id,
		name: displayName(listed.id),
		api: "openai-completions",
		provider: config.id,
		baseUrl,
		reasoning: listed.reasoning ?? true,
		// Both runtimes accept only `low`, `medium` and `high`; `xhigh` and `max` are offered only when named. A custom
		// endpoint keeps the full range, since it may be a service with the OpenAI levels.
		...(config.catalog === "openai" ? {} : { thinkingLevelMap: { minimal: null } }),
		input: ["text"],
		// A local runtime bills nothing, and a custom endpoint bills what this cannot know.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: window,
		// No output ceiling is reported, and a smaller invented one would cut long answers short.
		maxTokens: window,
	};
}

async function fetchServedModels(
	config: OpenAICompatibleConfig,
	baseUrl: string,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<Model<"openai-completions">[]> {
	const native =
		config.catalog === "lmstudio"
			? await fetchLmStudioModels(config, baseUrl, apiKey, signal)
			: config.catalog === "ollama"
				? await fetchOllamaModels(config, baseUrl, apiKey, signal)
				: undefined;
	// Whether the address is dead is judged once, by the OpenAI listing every server has.
	const listed = native ?? (await fetchOpenAIModels(config, baseUrl, apiKey, signal));
	return listed.map((model) => buildModel(config, baseUrl, model));
}

function openAICompatibleProvider(config: OpenAICompatibleConfig): Provider {
	const keyName = `${config.name} API key`;
	const ambientBaseUrl = async (env: (name: string) => Promise<string | undefined>) => {
		if (!config.baseUrlEnv) return undefined;
		const value = await env(config.baseUrlEnv);
		return value ? normalizeBaseUrl(value) : undefined;
	};
	return createProvider({
		id: config.id,
		name: config.name,
		...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
		auth: {
			apiKey: {
				name: keyName,
				async login(interaction) {
					interaction.signal.throwIfAborted();
					// A fixed address needs no question; a custom one is the point of the login.
					const baseUrl =
						config.baseUrl ??
						normalizeBaseUrl(
							await interaction.prompt({
								type: "text",
								message: "Enter the base URL (for example http://localhost:8080/v1)",
							}),
						);
					if (!baseUrl) throw new Error("No base URL was given");
					interaction.signal.throwIfAborted();
					// A local server authorizes everything until authentication is switched on, so the key is asked for
					// either way: optional on loopback, where an empty answer stores a placeholder, expected elsewhere.
					const optional = isLoopback(baseUrl);
					const typed = (
						await interaction.prompt({
							type: "secret",
							message: optional ? `Enter ${keyName} (leave empty if the server needs none)` : `Enter ${keyName}`,
						})
					).trim();
					if (!typed && !optional) throw new Error("No API key was given");
					interaction.signal.throwIfAborted();
					return {
						type: "api_key",
						key: typed || PLACEHOLDER_KEY,
						...(config.baseUrl ? {} : { env: { [BASE_URL_ENV]: baseUrl } }),
					};
				},
				// No unconditional fallback: an instance nobody activated resolves to nothing and stays out of the picker
				// until `/login` stores a credential or the environment names a key.
				async resolve({ ctx, credential, signal }) {
					signal.throwIfAborted();
					if (credential?.key)
						return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
					const env = (name: string) => ctx.env(name);
					const baseUrl = await ambientBaseUrl(env);
					// An ambient key activates a fixed instance, not a custom one: without an address it authorizes nothing.
					if (!config.baseUrl && !baseUrl) return undefined;
					const key = await env(config.keyEnv);
					signal.throwIfAborted();
					if (!key) return undefined;
					return {
						auth: { apiKey: key },
						...(baseUrl ? { env: { [BASE_URL_ENV]: baseUrl } } : {}),
						source: config.keyEnv,
					};
				},
			},
		},
		// A static list would claim models the server does not hold.
		models: [],
		async fetchModels(context) {
			// A models.json `baseUrl` override moves a fixed instance; a custom one keeps its address in the credential.
			const baseUrl = config.baseUrl ? (context.baseUrl ?? config.baseUrl) : storedBaseUrl(context.credential);
			if (!baseUrl) return [];
			return fetchServedModels(config, baseUrl, storedKey(context.credential), context.signal);
		},
		api: openAICompletionsApi(),
	});
}

export function ollamaProvider(): Provider {
	return openAICompatibleProvider({
		id: "ollama",
		name: "Ollama",
		baseUrl: OLLAMA_BASE_URL,
		keyEnv: "OLLAMA_API_KEY",
		catalog: "ollama",
	});
}

export function lmStudioProvider(): Provider {
	return openAICompatibleProvider({
		id: "lmstudio",
		name: "LM Studio",
		baseUrl: LMSTUDIO_BASE_URL,
		keyEnv: "LMSTUDIO_API_KEY",
		catalog: "lmstudio",
	});
}

/** An OpenAI-compatible instance whose address the user gives at login, or `CUSTOM_BASE_URL` with `CUSTOM_API_KEY`. */
export function customOpenAIProvider(): Provider {
	return openAICompatibleProvider({
		id: "custom",
		name: "Custom (OpenAI-compatible)",
		keyEnv: "CUSTOM_API_KEY",
		baseUrlEnv: "CUSTOM_BASE_URL",
		catalog: "openai",
	});
}
