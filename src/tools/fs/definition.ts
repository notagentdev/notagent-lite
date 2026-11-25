import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { Static, TSchema } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "../../extensions/types.ts";
import type { TypeBoxAgentTool } from "../types.ts";

export interface FileToolDefinition<Schema extends TSchema, Details>
	extends Omit<ToolDefinition<Schema, Details>, "renderCall" | "renderResult"> {
	execute(
		id: string,
		input: Static<Schema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<Details>,
		context?: Pick<ExtensionToolContext, "cwd" | "model">,
	): Promise<AgentToolResult<Details>>;
}

export function wrapFileTool<Schema extends TSchema, Details>(
	definition: FileToolDefinition<Schema, Details>,
): TypeBoxAgentTool<Schema, Details> {
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		outputSchema: definition.outputSchema,
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments,
		executionMode: definition.executionMode,
		execute: definition.execute,
	};
}
