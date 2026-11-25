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
	PowerShellOperations,
	PowerShellSpawnContext,
	PowerShellSpawnHook,
	PowerShellToolDetails,
	PowerShellToolInput,
	PowerShellToolOptions,
} from "./types.ts";

export const powershellToolSystemPromptContribution = {
	snippet: "Execute PowerShell commands",
	guidelines: SHELL_GUIDELINES,
} as const;

export function createLocalPowerShellOperations(options?: ShellOperationsOptions) {
	return createLocalOperations("powershell", options);
}

export function createPowerShellToolDefinition(cwd: string, options: ResolvedShellToolOptions): ShellDefinition;
export function createPowerShellToolDefinition(
	cwd: string,
	options?: ShellToolOptions,
): ShellDefinition | Promise<ShellDefinition>;
export function createPowerShellToolDefinition(cwd: string, options?: ShellToolOptions) {
	return createShellToolDefinition("powershell", cwd, options);
}

export function createPowerShellTool(cwd: string, options?: ShellToolOptions) {
	return createShellTool("powershell", cwd, options);
}
