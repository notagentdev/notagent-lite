import {
	createLocalOperations,
	createShellTool,
	createShellToolDefinition,
	type ResolvedShellToolOptions,
	SHELL_GUIDELINES,
	type ShellDefinition,
	type ShellOperationsOptions,
	type ShellToolOptions,
} from "./shell/tool.ts";

export type {
	BashOperations,
	BashSpawnContext,
	BashSpawnHook,
	BashToolDetails,
	BashToolInput,
	BashToolOptions,
	BashToolOutput,
} from "./types.ts";

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: SHELL_GUIDELINES,
} as const;

export function createLocalBashOperations(options?: ShellOperationsOptions) {
	return createLocalOperations("bash", options);
}

export function createBashToolDefinition(cwd: string, options: ResolvedShellToolOptions): ShellDefinition;
export function createBashToolDefinition(
	cwd: string,
	options?: ShellToolOptions,
): ShellDefinition | Promise<ShellDefinition>;
export function createBashToolDefinition(cwd: string, options?: ShellToolOptions) {
	return createShellToolDefinition("bash", cwd, options);
}

export function createBashTool(cwd: string, options?: ShellToolOptions) {
	return createShellTool("bash", cwd, options);
}
