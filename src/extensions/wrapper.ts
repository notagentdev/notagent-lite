import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionRunner, RegisteredTool } from "./types.ts";

export function createRegisteredTool(tool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	const definition = tool.definition;
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		outputSchema: definition.outputSchema,
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments,
		executionMode: definition.executionMode,
		execute: (id, params, signal, update) =>
			definition.execute(id, params, signal, update, runner.createToolContext(id, signal, tool.owner)),
	};
}

export function wrapRegisteredTool(tool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	return runner.wrapTool?.(tool) ?? createRegisteredTool(tool, runner);
}

export function wrapRegisteredTools(tools: readonly RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return tools.map((tool) => wrapRegisteredTool(tool, runner));
}
