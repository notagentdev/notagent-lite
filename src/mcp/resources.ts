import type { ImageContent, JsonValue, TextContent } from "@earendil-works/pi-ai";
import {
	type ContentBlock,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	limitMcpContent,
	type McpRequestOptions,
	type ReadResourceResult,
} from "@earendil-works/pi-mcp";
import { type TSchema, Type } from "typebox";
import type { McpExposure, ToolAnnotations, ToolDefinition } from "../extensions/index.ts";
import { toToolExposure } from "./exposure.ts";
import type { SaveMcpOutput } from "./output.ts";
import {
	convertMcpResult,
	jsonValue,
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
	LIST_MCP_RESOURCES_TOOL,
	type McpToolDetails,
	READ_MCP_RESOURCE_TOOL,
} from "./tools.ts";

export { LIST_MCP_RESOURCE_TEMPLATES_TOOL, LIST_MCP_RESOURCES_TOOL, READ_MCP_RESOURCE_TOOL };

/** A connected server that offers resources. */
export interface McpResourceServer {
	name: string;
	timeoutMs: number;
	resourcesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourcesResult>;
	resourceTemplatesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourceTemplatesResult>;
	readResource(uri: string, options: McpRequestOptions): Promise<ReadResourceResult>;
}

interface ResourceServerError {
	server: string;
	error: string;
}

/** MCP App user interfaces, which only hosts that render them can use. */
function isMcpAppResource(item: { uri?: string; uriTemplate?: string; mimeType?: string }): boolean {
	const uri = item.uri ?? item.uriTemplate ?? "";
	return uri.startsWith("ui://") || /;\s*profile\s*=\s*"?mcp-app"?/i.test(item.mimeType ?? "");
}

/** A listed resource or template without `_meta` and icons, tagged with its server. */
function listed<T extends { _meta?: unknown }>(server: string, item: T): Record<string, unknown> {
	const { _meta, icons, ...rest } = item as T & { icons?: unknown };
	return { server, ...rest };
}

const stringProperty = (description: string) => ({ type: "string", description });
const SERVER_FILTER = stringProperty("MCP server name. Omit to list every server with resources.");
const CURSOR = stringProperty("Opaque cursor from a previous call with the same server; omit for the first page.");
const LIST_PARAMETERS = {
	type: "object",
	properties: { server: SERVER_FILTER, cursor: CURSOR },
	additionalProperties: false,
};
const READ_PARAMETERS = {
	type: "object",
	properties: {
		server: stringProperty(
			"MCP server name exactly as configured. Must match the 'server' field returned by list_mcp_resources.",
		),
		uri: stringProperty("Resource URI to read. Must be one of the URIs returned by list_mcp_resources."),
	},
	required: ["server", "uri"],
	additionalProperties: false,
};

const optionalString = { type: "string" };
const LISTING_ERRORS = {
	type: "array",
	description: "Servers that could not be listed",
	items: {
		type: "object",
		properties: { server: { type: "string" }, error: { type: "string" } },
		required: ["server", "error"],
	},
};
const LIST_OUTPUT_SCHEMA = {
	type: "object",
	properties: {
		server: optionalString,
		resources: {
			type: "array",
			items: {
				type: "object",
				properties: {
					server: { type: "string" },
					uri: { type: "string" },
					name: { type: "string" },
					title: optionalString,
					description: optionalString,
					mimeType: optionalString,
					size: { type: "number" },
				},
				required: ["server", "uri", "name"],
			},
		},
		nextCursor: optionalString,
		errors: LISTING_ERRORS,
	},
	required: ["resources"],
};
const LIST_TEMPLATES_OUTPUT_SCHEMA = {
	type: "object",
	properties: {
		server: optionalString,
		resourceTemplates: {
			type: "array",
			items: {
				type: "object",
				properties: {
					server: { type: "string" },
					uriTemplate: { type: "string", description: "RFC 6570 URI template" },
					name: { type: "string" },
					title: optionalString,
					description: optionalString,
					mimeType: optionalString,
				},
				required: ["server", "uriTemplate", "name"],
			},
		},
		nextCursor: optionalString,
		errors: LISTING_ERRORS,
	},
	required: ["resourceTemplates"],
};
const READ_OUTPUT_SCHEMA = {
	type: "object",
	properties: {
		server: { type: "string" },
		uri: { type: "string" },
		contents: {
			type: "array",
			items: {
				anyOf: [
					{
						type: "object",
						properties: { uri: { type: "string" }, mimeType: optionalString, text: { type: "string" } },
						required: ["uri", "text"],
					},
					{
						type: "object",
						properties: {
							uri: { type: "string" },
							mimeType: optionalString,
							blob: { type: "string", description: "base64" },
						},
						required: ["uri", "blob"],
					},
				],
			},
		},
	},
	required: ["server", "uri", "contents"],
};

function stringArgument(params: unknown, key: string): string | undefined {
	const value = (params as Record<string, unknown> | undefined)?.[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${key} must be a string`);
	return value.trim() || undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function jsonResult(
	tool: string,
	server: string | undefined,
	payload: Record<string, unknown>,
	saveOutput: SaveMcpOutput,
): Promise<{ content: (TextContent | ImageContent)[]; details: McpToolDetails; structuredContent: JsonValue }> {
	const { content, fullOutputPath } = await limitMcpContent(
		[{ type: "text", text: JSON.stringify(payload) }],
		saveOutput,
	);
	return {
		content,
		details: { server: server ?? "", tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
		structuredContent: jsonValue(payload),
	};
}

/**
 * The three resource tools. `servers` returns the servers whose resources they reach, at call time.
 */
export function createMcpResourceToolDefinitions(options: {
	exposure: McpExposure;
	servers: (
		name?: string,
		signal?: AbortSignal,
	) => Promise<{
		servers: McpResourceServer[];
		errors: ResourceServerError[];
	}>;
	saveOutput: SaveMcpOutput;
}): ToolDefinition<TSchema, McpToolDetails>[] {
	const readOnly: ToolAnnotations = { readOnlyHint: true };

	const findServer = (servers: readonly McpResourceServer[], errors: readonly ResourceServerError[], name: string) => {
		const failure = errors.find((candidate) => candidate.server === name);
		if (failure) throw new Error(`MCP server "${name}" could not connect: ${failure.error}`);
		const server = servers.find((candidate) => candidate.name === name);
		if (!server) throw new Error(`MCP server "${name}" has no resources`);
		return server;
	};

	/** Preserve one-page navigation, and bound whole-catalogue requests across servers. */
	const list = async <T extends { _meta?: unknown; uri?: string; uriTemplate?: string; mimeType?: string }>(
		params: unknown,
		signal: AbortSignal | undefined,
		key: "resources" | "resourceTemplates",
		page: (
			server: McpResourceServer,
			cursor: string | undefined,
			options: McpRequestOptions,
		) => Promise<{
			items: T[];
			nextCursor?: string;
		}>,
	): Promise<Record<string, unknown>> => {
		const serverName = stringArgument(params, "server");
		const cursor = stringArgument(params, "cursor");
		if (cursor && !serverName) throw new Error("cursor can only be used when a server is specified");
		const deadline = AbortSignal.timeout(60_000);
		const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const { servers, errors } = await options.servers(serverName, operation);
		const selected = serverName
			? [findServer(servers, errors, serverName)]
			: servers.sort((a, b) => a.name.localeCompare(b.name));
		const items: Record<string, unknown>[] = [];
		let bytes = 0;
		let pages = 0;
		let nextCursor: string | undefined;
		for (const server of selected) {
			operation.throwIfAborted();
			const seen = new Set<string>();
			let next = cursor;
			if (next) seen.add(next);
			try {
				do {
					if (++pages > 128)
						throw new Error("MCP resource listing reached the page budget; list a single server with a cursor");
					const result = await page(server, next, { signal: operation, timeoutMs: server.timeoutMs });
					next = result.nextCursor;
					if (serverName) nextCursor = next;
					for (const item of result.items) {
						if (isMcpAppResource(item)) continue;
						const entry = listed(server.name, item);
						bytes += Buffer.byteLength(JSON.stringify(entry));
						if (bytes > 2 * 1024 * 1024 || items.length >= 1000) {
							throw new Error("MCP resource listing reached its result budget; some entries were omitted");
						}
						items.push(entry);
					}
					if (next && seen.has(next)) throw new Error("MCP resource listing repeated its cursor");
					if (next) seen.add(next);
				} while (!serverName && next);
			} catch (error) {
				operation.throwIfAborted();
				errors.push({ server: server.name, error: errorMessage(error) });
				if (bytes > 2 * 1024 * 1024 || pages > 128 || items.length >= 1000) break;
			}
		}
		return {
			...(serverName ? { server: serverName } : {}),
			[key]: items,
			...(nextCursor ? { nextCursor } : {}),
			...(errors.length ? { errors } : {}),
		};
	};

	const listResources: ToolDefinition<TSchema, McpToolDetails> = {
		name: LIST_MCP_RESOURCES_TOOL,
		label: LIST_MCP_RESOURCES_TOOL,
		description:
			"Lists resources provided by MCP servers. Resources allow servers to share data that provides context to language models, such as files, database schemas, or application-specific information. Prefer resources over web search when possible.",
		parameters: Type.Unsafe(LIST_PARAMETERS),
		outputSchema: Type.Unsafe(LIST_OUTPUT_SCHEMA),
		exposure: toToolExposure(options.exposure),
		annotations: readOnly,
		async execute(...[, params, signal]) {
			const payload = await list(params, signal, "resources", async (server, cursor, requestOptions) => {
				const result = await server.resourcesPage(cursor, requestOptions);
				return { items: result.resources, nextCursor: result.nextCursor };
			});
			return jsonResult(LIST_MCP_RESOURCES_TOOL, stringArgument(params, "server"), payload, options.saveOutput);
		},
	};

	const listTemplates: ToolDefinition<TSchema, McpToolDetails> = {
		name: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
		label: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
		description:
			"Lists resource templates provided by MCP servers. Parameterized resource templates allow servers to share data that takes parameters and provides context to language models, such as files, database schemas, or application-specific information. Prefer resource templates over web search when possible.",
		parameters: Type.Unsafe(LIST_PARAMETERS),
		outputSchema: Type.Unsafe(LIST_TEMPLATES_OUTPUT_SCHEMA),
		exposure: toToolExposure(options.exposure),
		annotations: readOnly,
		async execute(...[, params, signal]) {
			const payload = await list(params, signal, "resourceTemplates", async (server, cursor, requestOptions) => {
				const result = await server.resourceTemplatesPage(cursor, requestOptions);
				return { items: result.resourceTemplates, nextCursor: result.nextCursor };
			});
			return jsonResult(
				LIST_MCP_RESOURCE_TEMPLATES_TOOL,
				stringArgument(params, "server"),
				payload,
				options.saveOutput,
			);
		},
	};

	const readResource: ToolDefinition<TSchema, McpToolDetails> = {
		name: READ_MCP_RESOURCE_TOOL,
		label: READ_MCP_RESOURCE_TOOL,
		description: "Read a specific resource from an MCP server given the server name and resource URI.",
		parameters: Type.Unsafe(READ_PARAMETERS),
		outputSchema: Type.Unsafe(READ_OUTPUT_SCHEMA),
		exposure: toToolExposure(options.exposure),
		annotations: readOnly,
		async execute(...[, params, signal]) {
			const serverName = stringArgument(params, "server");
			const uri = stringArgument(params, "uri");
			if (!serverName) throw new Error("server must be provided");
			if (!uri) throw new Error("uri must be provided");
			const { servers, errors } = await options.servers(serverName, signal);
			const server = findServer(servers, errors, serverName);
			const result = await server.readResource(uri, { signal, timeoutMs: server.timeoutMs });
			// Several contents (for example a directory) are labeled with their URIs.
			const blocks: ContentBlock[] = result.contents.flatMap((contents) => [
				...(result.contents.length > 1 ? [{ type: "text" as const, text: `${contents.uri}:` }] : []),
				{ type: "resource" as const, resource: contents },
			]);
			const adapted = await convertMcpResult(
				server.name,
				READ_MCP_RESOURCE_TOOL,
				{
					content: blocks.length ? blocks : [{ type: "text", text: `Resource ${uri} is empty.` }],
				},
				{ saveOutput: options.saveOutput },
			);
			const contents = result.contents.map(({ _meta, ...rest }) => rest);
			return { ...adapted, structuredContent: jsonValue({ server: server.name, uri, contents }) };
		},
	};

	return [listResources, listTemplates, readResource];
}
