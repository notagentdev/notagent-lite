import {
	createBashTool as bash,
	createBashToolDefinition as bashDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type GrepToolOptions,
	createGrepToolDefinition as grepDefinition,
	createPowerShellTool as powershell,
	createPowerShellToolDefinition as powershellDefinition,
	resolveSearchBackend,
	type ShellDefinition,
	type ShellToolOptions,
	type Tool,
	type ToolsOptions,
} from "../tools/index.ts";

function shellTool(
	cwd: string,
	options: ShellToolOptions | undefined,
	wrap: typeof bash,
	define: typeof bashDefinition,
): ShellDefinition {
	if (options?.operations) return define(cwd, { ...options, operations: options.operations });
	if (options?.backend) return define(cwd, { ...options, backend: options.backend });
	const metadata = wrap(cwd, options);
	let pending: Promise<ShellDefinition> | undefined;
	let resolved: ShellDefinition | undefined;
	return {
		...metadata,
		get description() {
			return (
				resolved?.description ??
				`Execute a shell command in ${cwd}. The timeout is in seconds. Returns combined stdout and stderr up to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. If truncated, full output is saved to a temporary file.`
			);
		},
		async execute(...args) {
			args[2]?.throwIfAborted();
			pending ??= Promise.resolve(define(cwd, options)).then((definition) => {
				resolved = definition;
				return definition;
			});
			return (await pending).execute(...args);
		},
	};
}

export function createBashToolDefinition(cwd: string, options?: ShellToolOptions): ShellDefinition {
	return shellTool(cwd, options, bash, bashDefinition);
}

export function createPowerShellToolDefinition(cwd: string, options?: ShellToolOptions): ShellDefinition {
	return shellTool(cwd, options, powershell, powershellDefinition);
}

export function createGrepToolDefinition(cwd: string, options?: GrepToolOptions): ReturnType<typeof grepDefinition> {
	const tool = grepDefinition(cwd, options);
	if (options?.operations || options?.searchBackend !== undefined) return tool;
	let pending: Promise<ReturnType<typeof grepDefinition>> | undefined;
	let resolved: ReturnType<typeof grepDefinition> | undefined;
	return {
		...tool,
		get description() {
			return (
				resolved?.description ??
				"Search file contents for matching lines with paths and line numbers. Respects .gitignore and limits output."
			);
		},
		async execute(...args) {
			args[2]?.throwIfAborted();
			pending ??= resolveSearchBackend({ cwd }).then((searchBackend) => {
				resolved = grepDefinition(cwd, { ...options, searchBackend });
				return resolved;
			});
			return (await pending).execute(...args);
		},
	};
}

export {
	createBashToolDefinition as createBashTool,
	createEditToolDefinition as createEditTool,
	createFindToolDefinition as createFindTool,
	createGrepToolDefinition as createGrepTool,
	createLsToolDefinition as createLsTool,
	createPowerShellToolDefinition as createPowerShellTool,
	createReadToolDefinition as createReadTool,
	createWriteToolDefinition as createWriteTool,
};

export function createCodingTools(cwd: string, options?: ToolsOptions): Tool[] {
	const shell =
		process.platform === "win32"
			? createPowerShellToolDefinition(cwd, { agentDir: options?.agentDir, ...options?.powershell })
			: createBashToolDefinition(cwd, { agentDir: options?.agentDir, ...options?.bash });
	return [
		createReadToolDefinition(cwd, options?.read),
		shell,
		createEditToolDefinition(cwd, { mutations: options?.mutations, ...options?.edit }),
		createWriteToolDefinition(cwd, { mutations: options?.mutations, ...options?.write }),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadToolDefinition(cwd, options?.read),
		createGrepToolDefinition(cwd, { searchBackend: options?.searchBackend, ...options?.grep }),
		createFindToolDefinition(cwd, options?.find),
		createLsToolDefinition(cwd, options?.ls),
	];
}
