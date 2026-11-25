import type { TSchema } from "typebox";
import type {
	BashToolResultEvent,
	EditToolResultEvent,
	FindToolResultEvent,
	GrepToolResultEvent,
	IsToolCallEventType,
	LsToolResultEvent,
	PowerShellToolResultEvent,
	ReadToolResultEvent,
	RegisteredTool,
	ToolCallEvent,
	ToolDefinition,
	ToolResultEvent,
	WriteToolResultEvent,
} from "./types.ts";

export function defineTool<TParams extends TSchema, TDetails = unknown, TState = unknown>(
	tool: ToolDefinition<TParams, TDetails, TState>,
): typeof tool & RegisteredTool["definition"] {
	// The registry erases each tool's own parameter type after associating it with its schema.
	return tool as typeof tool & RegisteredTool["definition"];
}

// The tool name is the runtime discriminator. Custom tool input types are provided by callers.
export const isToolCallEventType = ((toolName: string, event: ToolCallEvent) =>
	event.toolName === toolName) as IsToolCallEventType;

export const isBashToolResult = (event: ToolResultEvent): event is BashToolResultEvent => event.toolName === "bash";
export const isPowerShellToolResult = (event: ToolResultEvent): event is PowerShellToolResultEvent =>
	event.toolName === "powershell";
export const isReadToolResult = (event: ToolResultEvent): event is ReadToolResultEvent => event.toolName === "read";
export const isEditToolResult = (event: ToolResultEvent): event is EditToolResultEvent => event.toolName === "edit";
export const isWriteToolResult = (event: ToolResultEvent): event is WriteToolResultEvent => event.toolName === "write";
export const isGrepToolResult = (event: ToolResultEvent): event is GrepToolResultEvent => event.toolName === "grep";
export const isFindToolResult = (event: ToolResultEvent): event is FindToolResultEvent => event.toolName === "find";
export const isLsToolResult = (event: ToolResultEvent): event is LsToolResultEvent => event.toolName === "ls";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
