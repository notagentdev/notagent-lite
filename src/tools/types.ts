import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import type { Static, TSchema } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "../extensions/index.ts";

import type { MutationCoordinator } from "./fs/mutation.ts";
import type { SearchBackend } from "./fs/ripgrep.ts";
import type { FileChanges } from "./shell/file-changes.ts";

export type BashToolInput = {
	/** Shell command to execute */
	command: string;
	/** Timeout in seconds. Session tools default to 600. */
	timeout?: number;
	run_in_background?: boolean;
	description?: string;
	disable_timeout?: boolean;
	/** Return only `ok` on success and save the output to a file (the quietShell experiment). */
	quiet?: boolean;
};

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
export type BashToolOutput = {
	/** Combined stdout and stderr, possibly truncated */
	output: string;
	truncated: boolean;
	output_incomplete?: boolean;
	descendants_may_be_running?: boolean;
	termination_error?: string;
	/** Full output, when truncated */
	full_output_path?: string;
	/** Why the full output could not be saved, when truncated and saving failed */
	full_output_error?: string;
	exit_code: number;
	wall_time_seconds: number;
};

export interface BashToolDetails {
	taskId?: string;
	outputIncomplete?: boolean;
	descendantsMayBeRunning?: boolean;
	descendantsStopped?: boolean;
	terminationError?: string;
	truncation?: TruncationResult;
	/** Index of the text block that carries the model-facing truncation notice. */
	truncationNoticeIndex?: number;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
	/** Files that changed while the command ran, for display. The model does not see them. */
	fileChanges?: FileChanges;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashExecutionResult {
	exitCode: number | null;
	outputIncomplete?: boolean;
	descendantsMayBeRunning?: boolean;
	descendantsStopped?: boolean;
	terminationError?: string;
}

export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<BashExecutionResult>;
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

export interface BashToolOptions {
	shellPreview?: boolean;
	/** Offer the `quiet` parameter (the quietShell experiment). */
	quietShell?: boolean;
	/** Tell the model to make small file changes in the shell (the shellEdits setting). */
	shellEdits?: boolean;
	/** Resolved agent directory whose bin child is prepended to PATH. */
	agentDir?: string;
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

export type ReadToolInput = {
	/** Path to the file to read (relative or absolute) */
	path: string;
	/** Line number to start reading from (1-indexed) */
	offset?: number;
	/** Maximum number of lines to read */
	limit?: number;
};

/**
 * Result for programmatic callers such as codemode scripts: the text for text files, and an image
 * block for images that codemode's `image()` accepts. `note` is the text that goes with the image,
 * such as resize hints. Property descriptions are left out so the type stays on one line in tool
 * descriptions.
 */
export type ReadToolOutput =
	| string
	| {
			type: "image";
			data: string;
			mimeType: string;
			note: string;
	  };

export interface ReadToolDetails {
	truncation?: TruncationResult;
	/**
	 * Id of the model that was selected when the image was read, if it has no image input. Shown to the user only:
	 * the model gets pi-ai's placeholder per request, so the stored result stays right after a model switch.
	 */
	imageUnsupportedByModel?: string;
}

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines
	 * that will be shown are kept in memory; otherwise readFile loads the whole file. Stop reading when
	 * the signal aborts; the read tool also stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}

export type WriteToolInput = {
	/** Path to the file to write (relative or absolute) */
	path: string;
	/** Content to write to the file */
	content: string;
};

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
}

export interface WriteToolOptions {
	leanResult?: boolean;
	/** Offer the `then_run` parameter (the thenRun experiment). */
	thenRun?: boolean;
	mutations?: MutationCoordinator;
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
}

export type EditToolInput = {
	/** Path to the file to edit (relative or absolute) */
	path: string;
	/** One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead. */
	edits: Array<{
		/** Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call. */
		oldText: string;
		/** Replacement text for this targeted edit. */
		newText: string;
	}>;
};

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

export interface EditToolOptions {
	leanResult?: boolean;
	/** Offer the `then_run` parameter (the thenRun experiment). */
	thenRun?: boolean;
	mutations?: MutationCoordinator;
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

export type GrepToolInput = {
	/** Search pattern (regex or literal string) */
	pattern: string;
	/** Directory or file to search (default: current directory) */
	path?: string;
	/** Filter files by glob pattern relative to path, e.g. 'src/** /*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth */
	glob?: string;
	/** Case-insensitive search (default: false) */
	ignoreCase?: boolean;
	/** Treat pattern as literal string instead of regex (default: false) */
	literal?: boolean;
	/** Number of lines to show before and after each match (default: 0) */
	context?: number;
	/** Maximum number of matches to return (default: 100) */
	limit?: number;
};

export interface GrepToolDetails {
	truncation?: TruncationResult;
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

/**
 * Pluggable operations for the grep tool.
 * The search uses the local filesystem. To search a remote system, override the tool's execute().
 */
export interface GrepOperations {
	/** Check if path is a directory. Throws if path does not exist. */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/**
	 * @deprecated Ignored. Override the tool's execute() for remote search.
	 */
	readFile?: (absolutePath: string) => Promise<string> | string;
}

export interface GrepToolOptions {
	searchPreview?: boolean;
	/** Session-selected executable path or "none". Omission uses the built-in JavaScript engine. */
	searchBackend?: SearchBackend;
	/** Custom filesystem metadata operations for grep. */
	operations?: GrepOperations;
}

export type FindToolInput = {
	/** Glob pattern relative to the search directory, e.g. 'src/** /*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth */
	pattern: string;
	/** Directory to search in (default: current directory) */
	path?: string;
	/** Maximum number of results (default: 1000) */
	limit?: number;
};

export interface FindToolDetails {
	truncation?: TruncationResult;
	resultLimitReached?: number;
}

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (for example SSH).
 */
export interface FindOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Find files matching glob pattern. Returns relative or absolute paths. */
	glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

export interface FindToolOptions {
	searchPreview?: boolean;
	/** Custom operations for find. Default: local filesystem plus fd */
	operations?: FindOperations;
}

export type LsToolInput = {
	/** Directory to list (default: current directory) */
	path?: string;
	/** Maximum number of entries to return (default: 500) */
	limit?: number;
};

export interface LsToolDetails {
	truncation?: TruncationResult;
	entryLimitReached?: number;
}

/**
 * Pluggable operations for the ls tool.
 * Override these to delegate directory listing to remote systems (for example SSH).
 */
export interface LsOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Get file or directory stats. Throws if not found. */
	stat: (absolutePath: string) => Promise<{ isDirectory: () => boolean }> | { isDirectory: () => boolean };
	/** Read directory entries */
	readdir: (absolutePath: string) => Promise<string[]> | string[];
}

export interface LsToolOptions {
	searchPreview?: boolean;
	/** Custom operations for directory listing. Default: local filesystem */
	operations?: LsOperations;
}

export type PowerShellOperations = BashOperations;

export type PowerShellSpawnContext = BashSpawnContext;

export type PowerShellSpawnHook = BashSpawnHook;

export type PowerShellToolDetails = BashToolDetails;

export type PowerShellToolInput = BashToolInput;

export interface PowerShellToolOptions
	extends Pick<
		BashToolOptions,
		"operations" | "exposeSessionEnvironment" | "spawnHook" | "agentDir" | "shellPreview" | "quietShell" | "shellEdits"
	> {}

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Whether the first output line was partially truncated: an over-long line at the end, possibly followed by blank lines (only for tail truncation) */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

export type Tool = AgentTool<any>;

export type ToolDef = ToolDefinition<any, any>;

export type ToolName = "read" | "bash" | "powershell" | "edit" | "write" | "grep" | "find" | "ls";

export interface ToolsOptions {
	searchBackend?: SearchBackend;
	agentDir?: string;
	mutations?: MutationCoordinator;
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	powershell?: PowerShellToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
}

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	/** Set once the full output goes to a file. While output streams in, `saved` means the file is being written. */
	fullOutputFile?: OutputFileResult;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

/**
 * An `AgentTool` with a TypeBox parameter schema whose `execute` and `prepareArguments` are typed by TypeBox's
 * `Static`, as the built-in tools are (pi-agent-core types `params` through pi-schema, which maps only the common
 * TypeBox kinds). Spreads into a `ToolDefinition` of the same schema.
 */
export type TypeBoxAgentTool<TParams extends TSchema = TSchema, TDetails = any> = Omit<
	AgentTool<TParams, TDetails>,
	"prepareArguments" | "execute"
> & {
	prepareArguments?: (args: unknown) => Static<TParams>;
	execute: (
		toolCallId: string,
		params: Static<TParams>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Promise<AgentToolResult<TDetails>>;
};

/** Creates the context for one tool call. */
export type ToolContextFactory = (toolCallId: string, signal: AbortSignal | undefined) => ExtensionToolContext;

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
export type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

export interface FuzzyMatchResult {
	/** Whether a match was found */
	found: boolean;
	/** The index where the match starts (in the content that should be used for replacement) */
	index: number;
	/** Length of the matched text */
	matchLength: number;
	/** Whether fuzzy matching was used (false = exact match) */
	usedFuzzyMatch: boolean;
	/**
	 * The content to use for replacement operations.
	 * When exact match: original content. When fuzzy match: normalized content.
	 */
	contentForReplacement: string;
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent` */
	replacements: TextReplacement[];
}

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	diff: string;
	patch: string;
	firstChangedLine: number | undefined;
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
}

export interface EditDiffError {
	error: string;
}

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string; error?: string } | { kind: "failed"; error: string };

export type ToolRenderResultLike<TDetails> = {
	content: (TextContent | ImageContent)[];
	details: TDetails;
};
