import { createBashTool, createBashToolDefinition } from "./bash.ts";
import { createEditTool, createEditToolDefinition } from "./edit.ts";
import { createFindTool, createFindToolDefinition } from "./find.ts";
import { createGrepTool, createGrepToolDefinition } from "./grep.ts";
import { createLsTool, createLsToolDefinition } from "./ls.ts";
import { createPowerShellTool, createPowerShellToolDefinition } from "./powershell.ts";
import { createReadTool, createReadToolDefinition } from "./read.ts";
import type { ShellRunner } from "./shell/index.ts";
import type { ShellDefinition, ShellSessionPolicy, ShellToolOptions } from "./shell/tool.ts";
import { withThenRun } from "./then-run.ts";
import type { Tool, ToolDef, ToolName, ToolsOptions } from "./types.ts";
import { createWriteTool, createWriteToolDefinition } from "./write.ts";

export * from "./bash.ts";
export * from "./edit.ts";
export * from "./find.ts";
export { createMutationCoordinator, type MutationCoordinator, withFileMutationQueue } from "./fs/mutation.ts";
export { resolveSearchBackend, type SearchBackend, type SearchDiscoveryOptions } from "./fs/ripgrep.ts";
export * from "./grep.ts";
export * from "./ls.ts";
export { writeOutputFile } from "./output/files.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	OutputAccumulator,
	type OutputStream,
	sliceHead,
	sliceTail,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./output/index.ts";
export * from "./powershell.ts";
export * from "./read.ts";
export { ChangeRecorder } from "./shell/change-recorder.ts";
export { type FileChange, type FileChanges, fileChangesOf } from "./shell/file-changes.ts";
export * from "./shell/index.ts";
export {
	type ShellDefinition,
	type ShellEnvironment,
	type ShellOperationsOptions,
	type ShellSessionPolicy,
	ShellToolError,
	type ShellToolOptions,
} from "./shell/tool.ts";
export {
	createTaskToolDefinitions,
	ShellTaskManager,
	TASK_NOTIFICATION_TYPE,
	TASK_TOOL_NAMES,
	taskNotification,
} from "./tasks/index.ts";
export type { BashExecutionResult, Tool, ToolDef, ToolName, ToolsOptions } from "./types.ts";
export { combineUsage } from "./usage.ts";
export * from "./write.ts";

export interface SessionShell extends ShellRunner {
	secondaryPowerShell?: ShellRunner;
}

type BackendSelection = Pick<SessionShell, "dialect" | "secondaryPowerShell">;
export const readOnlyToolNames = ["read", "grep", "find", "ls"] as const;
export const allToolNames: ReadonlySet<ToolName> = new Set([
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
]);

export function getDefaultToolNames(backend?: BackendSelection): readonly ToolName[] {
	if (backend?.secondaryPowerShell) return ["read", "bash", "powershell", "edit", "write"];
	return ["read", primaryShell(backend), "edit", "write"];
}

function primaryShell(backend?: BackendSelection): "bash" | "powershell" {
	if (backend) return backend.dialect === "bash" ? "bash" : "powershell";
	return process.platform === "win32" ? "powershell" : "bash";
}

export function getBuiltInToolNames(backend?: BackendSelection): readonly ToolName[] {
	return [...getDefaultToolNames(backend), "grep", "find", "ls"];
}

export const defaultToolNames = getDefaultToolNames();
export const builtInToolNames = getBuiltInToolNames();

function shellDefinition(
	cwd: string,
	options: ShellToolOptions,
	createDefinition: typeof createBashToolDefinition,
	createWrapper: typeof createBashTool,
): ToolDef {
	const wrapper = createWrapper(cwd, options);
	let pending: Promise<ShellDefinition> | undefined;
	return {
		...wrapper,
		async execute(...args: Parameters<ShellDefinition["execute"]>) {
			pending ??= Promise.resolve(createDefinition(cwd, options));
			return (await pending).execute(...args);
		},
	};
}

type Factory<Result> = (
	cwd: string,
	options?: ToolsOptions,
	backend?: SessionShell,
	session?: ShellSessionPolicy,
) => Result;
const definitions: Record<ToolName, Factory<ToolDef>> = {
	read: (cwd, options) => createReadToolDefinition(cwd, options?.read),
	bash: (cwd, options, backend, session) =>
		shellDefinition(
			cwd,
			{ agentDir: options?.agentDir, ...options?.bash, backend, session },
			createBashToolDefinition,
			createBashTool,
		),
	powershell: (cwd, options, backend, session) =>
		shellDefinition(
			cwd,
			{
				agentDir: options?.agentDir,
				...options?.powershell,
				backend: backend?.secondaryPowerShell ?? backend,
				secondaryPowerShell: Boolean(backend?.secondaryPowerShell),
				session,
			},
			createPowerShellToolDefinition,
			createPowerShellTool,
		),
	edit: (cwd, options, backend) => {
		const edit = createEditToolDefinition(cwd, { mutations: options?.mutations, ...options?.edit });
		return options?.edit?.thenRun ? withThenRun(edit, primaryShell(backend)) : edit;
	},
	write: (cwd, options, backend) => {
		const write = createWriteToolDefinition(cwd, { mutations: options?.mutations, ...options?.write });
		return options?.write?.thenRun ? withThenRun(write, primaryShell(backend)) : write;
	},
	grep: (cwd, options) => createGrepToolDefinition(cwd, { searchBackend: options?.searchBackend, ...options?.grep }),
	find: (cwd, options) => createFindToolDefinition(cwd, options?.find),
	ls: (cwd, options) => createLsToolDefinition(cwd, options?.ls),
};

const tools: Record<ToolName, Factory<Tool>> = {
	read: (cwd, options) => createReadTool(cwd, options?.read),
	bash: (cwd, options, backend) => createBashTool(cwd, { agentDir: options?.agentDir, ...options?.bash, backend }),
	powershell: (cwd, options, backend) =>
		createPowerShellTool(cwd, {
			agentDir: options?.agentDir,
			...options?.powershell,
			backend: backend?.secondaryPowerShell ?? backend,
			secondaryPowerShell: Boolean(backend?.secondaryPowerShell),
		}),
	edit: (cwd, options) => createEditTool(cwd, { mutations: options?.mutations, ...options?.edit }),
	write: (cwd, options) => createWriteTool(cwd, { mutations: options?.mutations, ...options?.write }),
	grep: (cwd, options) => createGrepTool(cwd, { searchBackend: options?.searchBackend, ...options?.grep }),
	find: (cwd, options) => createFindTool(cwd, options?.find),
	ls: (cwd, options) => createLsTool(cwd, options?.ls),
};

export function createToolDefinition(name: ToolName, cwd: string, options?: ToolsOptions): ToolDef {
	const create = Object.hasOwn(definitions, name) ? definitions[name] : undefined;
	if (!create) throw new Error(`Unknown tool name: ${name}`);
	return create(cwd, options);
}

export function createTool(name: ToolName, cwd: string, options?: ToolsOptions): Tool {
	const create = Object.hasOwn(tools, name) ? tools[name] : undefined;
	if (!create) throw new Error(`Unknown tool name: ${name}`);
	return create(cwd, options);
}

export function createCodingToolDefinitions(
	cwd: string,
	options?: ToolsOptions,
	backend?: SessionShell,
	session?: ShellSessionPolicy,
): ToolDef[] {
	return getDefaultToolNames(backend).map((name) => definitions[name](cwd, options, backend, session));
}

export function createCodingTools(cwd: string, options?: ToolsOptions, backend?: SessionShell): Tool[] {
	return getDefaultToolNames(backend).map((name) => tools[name](cwd, options, backend));
}

export function createReadOnlyToolDefinitions(cwd: string, options?: ToolsOptions): ToolDef[] {
	return readOnlyToolNames.map((name) => definitions[name](cwd, options));
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return readOnlyToolNames.map((name) => tools[name](cwd, options));
}

function createAll<Result>(factories: Record<ToolName, Factory<Result>>, cwd: string, options?: ToolsOptions) {
	const create = (name: ToolName) => factories[name](cwd, options);
	return {
		read: create("read"),
		bash: create("bash"),
		powershell: create("powershell"),
		edit: create("edit"),
		write: create("write"),
		grep: create("grep"),
		find: create("find"),
		ls: create("ls"),
	};
}

export function createAllToolDefinitions(cwd: string, options?: ToolsOptions): Record<ToolName, ToolDef> {
	return createAll(definitions, cwd, options);
}

export function createAllTools(cwd: string, options?: ToolsOptions): Record<ToolName, Tool> {
	return createAll(tools, cwd, options);
}

export { type AttachmentImageOptions, attachedImage, readAttachment } from "./fs/attachment.ts";
export { writePreviewLines } from "./fs/diff.ts";
export { detectImage, verifiedImage } from "./fs/image.ts";
