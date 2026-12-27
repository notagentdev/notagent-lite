import type { JsonValue } from "@earendil-works/pi-ai";
import {
	type CallToolResult,
	type LlmContent,
	limitMcpContent,
	mcpNamespace,
	normalizeMcpInputSchema,
	type Tool,
} from "@earendil-works/pi-mcp";
import { type TSchema, Type } from "typebox";
import { isRecord } from "../config/index.ts";
import type { AgentToolResult, McpExposure, ToolAnnotations, ToolDefinition } from "../extensions/index.ts";
import { detectImage, inlineImage } from "../tools/index.ts";
import { toToolExposure } from "./exposure.ts";
import type { SaveMcpOutput } from "./output.ts";
import { createMcpResultSchema } from "./result-schema.ts";
import { MAX_TOOL_DESCRIPTION, type McpServerConnection } from "./runtime.ts";

export const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
export const LIST_MCP_RESOURCE_TEMPLATES_TOOL = "list_mcp_resource_templates";
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

export interface McpToolDetails {
	server: string;
	tool: string;
	fullOutputPath?: string;
}

export function jsonValue(value: unknown): JsonValue {
	// Only protocol JSON reaches the tool boundary. JSON serialization also removes optional undefined properties.
	return JSON.parse(JSON.stringify(value));
}

const MAX_IMAGE_DATA = 1024 * 1024;

/**
 * An image goes to the model only when it decodes, with the type its bytes have. A provider refuses a broken one, and
 * with it every later request of the session, because the image stays in the history.
 */
async function binary(data: string, mimeType: unknown, saveOutput: SaveMcpOutput): Promise<LlmContent[]> {
	const type = typeof mimeType === "string" ? mimeType : "unknown type";
	const bytes = Buffer.from(data, "base64");
	const isImage = type.startsWith("image/");
	const small = data.length <= MAX_IMAGE_DATA;
	const detected = isImage && small ? detectImage(bytes) : undefined;
	const image =
		detected && (await inlineImage({ bytes, mimeType: detected, resize: true, options: { maxBytes: MAX_IMAGE_DATA } }));
	if (image) {
		const hints = image.hints.map((text) => ({ type: "text" as const, text }));
		return [{ type: "image", data: image.data, mimeType: image.mimeType }, ...hints];
	}
	const path = await saveOutput(bytes, "bin");
	const problem = isImage && small ? " is not a readable image. It was" : "";
	return [{ type: "text", text: `MCP binary content (${type})${problem} saved to ${path}` }];
}

async function resultBlock(
	block: unknown,
	server: string,
	resources: boolean,
	saveOutput: SaveMcpOutput,
): Promise<LlmContent[]> {
	const text = (value: string): LlmContent[] => [{ type: "text", text: value }];
	if (!isRecord(block) || typeof block.type !== "string") return text("MCP returned a malformed content block.");
	switch (block.type) {
		case "text":
			if (typeof block.text === "string") return text(block.text);
			break;
		case "image":
		case "audio":
			if (typeof block.data === "string") return binary(block.data, block.mimeType, saveOutput);
			break;
		case "resource_link":
			if (typeof block.uri === "string") {
				const label = typeof block.name === "string" ? `${block.name} (${block.uri})` : block.uri;
				return text(
					`MCP resource ${label}${resources ? ` — use ${READ_MCP_RESOURCE_TOOL} with server "${server}"` : ""}`,
				);
			}
			break;
		case "resource":
			if (isRecord(block.resource)) {
				if (typeof block.resource.text === "string") return text(block.resource.text);
				if (typeof block.resource.blob === "string")
					return binary(block.resource.blob, block.resource.mimeType, saveOutput);
			}
			break;
		default:
			return text(`MCP returned an unsupported "${block.type.slice(0, 80)}" content block.`);
	}
	return text(`MCP returned a malformed "${block.type}" content block.`);
}

export async function convertMcpResult(
	server: string,
	tool: string,
	result: CallToolResult,
	options: {
		readableResources?: boolean;
		repeated?: boolean;
		saveOutput: SaveMcpOutput;
	},
): Promise<AgentToolResult<McpToolDetails>> {
	const blocks: LlmContent[] = [];
	let imageCount = 0;
	for (const block of result.content) {
		const converted = await resultBlock(block, server, options.readableResources ?? false, options.saveOutput);
		const [image] = converted;
		if (image?.type === "image" && ++imageCount > 4) {
			const path = await options.saveOutput(Buffer.from(image.data, "base64"), "bin");
			blocks.push({ type: "text", text: `MCP image saved to ${path}` });
		} else blocks.push(...converted);
	}
	if (!blocks.length && result.structuredContent !== undefined) {
		blocks.push({ type: "text", text: JSON.stringify(result.structuredContent) });
	}
	if (result.isError && !blocks.some((block) => block.type === "text" && block.text.trim())) {
		blocks.push({ type: "text", text: `MCP tool ${server}/${tool} returned an error` });
	}
	const { content, fullOutputPath } = await limitMcpContent(blocks, options.saveOutput);
	const repeat = "The MCP tool may have run twice.";
	if (options.repeated) content.push({ type: "text", text: repeat });
	const { _meta, ...envelope } = result;
	return {
		content,
		details: { server, tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
		structuredContent: jsonValue(options.repeated ? { ...envelope, warning: repeat } : envelope),
		...(result.isError ? { isError: true } : {}),
	};
}

export function createMcpToolDefinition(options: {
	name: string;
	tool: Tool;
	exposure: McpExposure;
	connection: McpServerConnection;
	saveOutput: SaveMcpOutput;
	/** The system prompt section that lists the server ({@link ToolNamespace.listedIn}). */
	listedIn?: string;
}): ToolDefinition<TSchema, McpToolDetails> {
	const { tool, connection } = options;
	const { name: server, config, scope } = connection.entry;
	const annotations: ToolAnnotations = {};
	for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
		const value = tool.annotations?.[hint];
		if (typeof value === "boolean") annotations[hint] = value;
	}
	const description =
		[tool.description, tool.title, tool.annotations?.title]
			.find((value) => typeof value === "string" && value.trim())
			?.trim() || `MCP tool ${tool.name} from server ${server}`;
	const schema = normalizeMcpInputSchema(tool.inputSchema);
	return {
		name: options.name,
		label: `${server}/${tool.name}`,
		description: description.slice(0, MAX_TOOL_DESCRIPTION),
		parameters: Type.Unsafe({ ...schema, type: "object" }),
		outputSchema: Type.Unsafe(createMcpResultSchema(isRecord(tool.outputSchema) ? tool.outputSchema : undefined)),
		exposure: toToolExposure(options.exposure),
		defaultActive: options.exposure === "direct",
		namespace: {
			name: mcpNamespace(server),
			description: config.description?.slice(0, MAX_TOOL_DESCRIPTION),
			instructions: connection.instructions,
			...(options.listedIn ? { listedIn: options.listedIn } : {}),
		},
		annotations,
		mcpServer: { name: server, source: scope === "global" ? "user" : scope === "project" ? "project" : "plugin" },
		async execute(...[, params, signal, onUpdate]) {
			const { result, repeated } = await connection.callTool(tool.name, isRecord(params) ? params : {}, {
				signal,
				onProgress: ({ message, total, progress }) =>
					onUpdate?.({
						content: [
							{ type: "text", text: message ?? `Progress ${progress}${total === undefined ? "" : `/${total}`}` },
						],
						details: { server, tool: tool.name },
					}),
			});
			return convertMcpResult(server, tool.name, result, {
				repeated,
				readableResources: connection.resources,
				saveOutput: options.saveOutput,
			});
		},
	};
}
