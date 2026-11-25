import { isRecord } from "../config/index.ts";
import type { McpServerConfig } from "../extensions/index.ts";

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

export function secureUrl(url: URL | undefined): boolean {
	if (!url || url.username || url.password) return false;
	return (
		url.protocol === "https:" ||
		(url.protocol === "http:" && (loopback.has(url.hostname) || /^127(?:[.]\d{1,3}){3}$/.test(url.hostname)))
	);
}

function validateTransport(config: Record<string, unknown>): string | undefined {
	const { type, url, command, headers, oauth, auth, args, env, cwd } = config;
	if (type === "sse") return "legacy SSE transport is not supported; use the streamable HTTP URL";
	if (typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
		const parsed = parseUrl(url);
		if (!parsed || !["http:", "https:"].includes(parsed.protocol)) return "url must be an http or https URL";
		if (headers !== undefined && !isStringMap(headers)) return "headers must map names to strings";
		if (parsed.username || parsed.password) return "url must not contain credentials";
		if (
			(oauth !== undefined || auth !== undefined || (isRecord(headers) && Object.keys(headers).length)) &&
			!secureUrl(parsed)
		) {
			return "headers and authentication require HTTPS or a loopback HTTP URL";
		}
		const oauthError = validateOAuth(oauth);
		if (oauthError) return oauthError;
		if (auth !== undefined) {
			if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) {
				return "auth.provider must be a provider name";
			}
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
	if (
		timeout !== undefined &&
		(typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483)
	) {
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
