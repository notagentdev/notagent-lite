import { isRecord } from "./helpers.ts";
import type { McpServerConfig, McpServerRegistry, RegisteredMcpServer } from "./types.ts";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const exposures = new Set(["codemode", "deferred", "direct", "hidden"]);

function parseUrl(value: unknown): URL | undefined {
	if (typeof value === "string" && URL.canParse(value)) return new URL(value);
}

function isStringMap(value: unknown): boolean {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function normalizeExposure(value: unknown): unknown {
	return value === "codemode-deferred" ? "codemode" : value;
}

function isExposure(value: unknown): boolean {
	return typeof value === "string" && exposures.has(value);
}

function validateOAuth(value: unknown): string | undefined {
	if (value === undefined) return;
	if (!isRecord(value)) return "oauth must be an object";
	for (const key of ["clientId", "clientSecret", "scope"]) {
		if (value[key] !== undefined && typeof value[key] !== "string") return `oauth.${key} must be a string`;
	}
	const { clientName, callbackUrl, callbackPort, clientRegistration, authServerMetadataUrl } = value;
	if (clientName !== undefined && (typeof clientName !== "string" || !clientName.trim())) {
		return "oauth.clientName must be a non-empty string";
	}
	if (
		callbackPort !== undefined &&
		(typeof callbackPort !== "number" || !Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535)
	) {
		return "oauth.callbackPort must be a port number";
	}
	const callback = parseUrl(callbackUrl);
	if (
		callbackUrl !== undefined &&
		(callback?.protocol !== "http:" || !loopback.has(callback.hostname) || callback.search || callback.hash)
	) {
		return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment";
	}
	if (callback?.port && callbackPort !== undefined && Number(callback.port) !== callbackPort) {
		return "oauth.callbackUrl and oauth.callbackPort name different ports";
	}
	if (clientRegistration !== undefined && !["auto", "dcr", "cimd"].some((mode) => mode === clientRegistration)) {
		return 'oauth.clientRegistration must be "auto", "dcr", or "cimd"';
	}
	if (clientRegistration === "cimd") {
		if (value.clientId !== undefined || clientName !== undefined) {
			return 'oauth.clientRegistration "cimd" cannot be combined with oauth.clientId or oauth.clientName';
		}
		if (callback && (callback.hostname === "[::1]" || callback.pathname !== "/callback")) {
			return 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
		}
	}
	if (authServerMetadataUrl !== undefined && !secureUrl(parseUrl(authServerMetadataUrl))) {
		return "oauth.authServerMetadataUrl must be an https URL, or http on localhost, 127.0.0.1, or [::1]";
	}
}

function secureUrl(url: URL | undefined): boolean {
	return !!url && (url.protocol === "https:" || (url.protocol === "http:" && loopback.has(url.hostname)));
}

function validateTransport(config: Record<string, unknown>): string | undefined {
	const { type, url, command, headers, oauth, auth, args, env, cwd } = config;
	if (type === "sse") return "legacy SSE transport is not supported; use the streamable HTTP URL";
	if (typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
		const parsed = parseUrl(url);
		if (!parsed || !["http:", "https:"].includes(parsed.protocol)) return "url must be an http or https URL";
		if (headers !== undefined && !isStringMap(headers)) return "headers must map names to strings";
		const oauthError = validateOAuth(oauth);
		if (oauthError) return oauthError;
		if (auth !== undefined) {
			if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) {
				return "auth.provider must be a provider name";
			}
			if (!secureUrl(parsed)) return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
		}
		return;
	}
	if (typeof command !== "string" || (type !== undefined && type !== "stdio")) {
		return 'needs either "command" (stdio) or "url" (streamable HTTP)';
	}
	if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))) {
		return "args must be an array of strings";
	}
	if (env !== undefined && !isStringMap(env)) return "env must map names to strings";
	if (cwd !== undefined && typeof cwd !== "string") return "cwd must be a string";
}

function validateFields(config: Record<string, unknown>): string | undefined {
	const { enabled, timeout, description, exposure, toolExposure } = config;
	if (enabled !== undefined && typeof enabled !== "boolean") return "enabled must be a boolean";
	if (description !== undefined && typeof description !== "string") return "description must be a string";
	if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0))) {
		return "timeout must be a positive number of seconds";
	}
	const transportError = validateTransport(config);
	if (transportError) return transportError;
	if (exposure !== undefined && !isExposure(normalizeExposure(exposure))) return "invalid exposure";
	if (toolExposure !== undefined) {
		if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
		for (const [tool, value] of Object.entries(toolExposure)) {
			if (!isExposure(normalizeExposure(value))) return `invalid exposure for tool "${tool}"`;
		}
	}
}

export function validateMcpServerConfig(name: string, raw: unknown): McpServerConfig | string {
	if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) return `invalid server name "${name}"`;
	if (!isRecord(raw)) return `server "${name}" must be an object`;
	const error = validateFields(raw);
	if (error) return `server "${name}": ${error}`;

	const config = structuredClone(raw);
	if (config.exposure !== undefined) config.exposure = normalizeExposure(config.exposure);
	if (isRecord(config.toolExposure)) {
		config.toolExposure = Object.fromEntries(
			Object.entries(config.toolExposure).map(([tool, value]) => [tool, normalizeExposure(value)]),
		);
	}
	if (config.type === "streamable-http") config.type = "http";
	// All public fields have been checked by the validators above.
	return config as Record<string, unknown> & McpServerConfig;
}

export class McpServers implements McpServerRegistry {
	private servers = new Map<string, { owner: string; server: RegisteredMcpServer }>();
	private listener?: () => void;

	fork(): McpServers {
		const staged = new McpServers();
		staged.servers = new Map(this.servers);
		return staged;
	}

	register(server: RegisteredMcpServer, owner = server.extensionPath): void {
		const { name, extensionPath } = server;
		const previous = this.servers.get(name);
		if (previous && previous.owner !== owner) {
			throw new Error(`MCP server "${name}" is already registered by extension "${previous.server.extensionPath}"`);
		}
		const namespace = name.replaceAll("-", "_");
		for (const existing of this.servers.keys()) {
			if (existing !== name && existing.replaceAll("-", "_") === namespace) {
				throw new Error(`MCP server "${name}" conflicts with registered server "${existing}"`);
			}
		}
		const config = validateMcpServerConfig(name, server.config);
		if (typeof config === "string") throw new Error(config);
		this.servers.set(name, { owner, server: { name, extensionPath, config } });
		this.listener?.();
	}

	commit(staged: McpServers): void {
		this.servers = new Map(staged.servers);
		this.listener?.();
	}

	unregister(name: string, owner: string): void {
		if (this.servers.get(name)?.owner !== owner) return;
		this.servers.delete(name);
		this.listener?.();
	}

	get(name: string): RegisteredMcpServer | undefined {
		return structuredClone(this.servers.get(name)?.server);
	}

	list(): RegisteredMcpServer[] {
		return structuredClone([...this.servers.values()].map(({ server }) => server));
	}

	owned(owner: string): RegisteredMcpServer[] {
		return structuredClone(
			[...this.servers.values()].filter((entry) => entry.owner === owner).map(({ server }) => server),
		);
	}

	setChangeListener(listener: (() => void) | undefined): void {
		this.listener = listener;
	}
}
