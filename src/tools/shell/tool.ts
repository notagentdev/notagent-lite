import { delimiter, join } from "node:path";
import { Type } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "../../extensions/index.ts";
import type { OwnedProcess, ProcessOutcome } from "../../process/index.ts";
import {
	consumeOutput,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	OutputAccumulator,
	type OutputSnapshot,
	type OutputStream,
} from "../output/index.ts";
import {
	DEFAULT_SHELL_TIMEOUT,
	MAX_BACKGROUND_TIMEOUT,
	MAX_FOREGROUND_TIMEOUT,
	renderDetachedResult,
	type ShellTaskManager,
	shellExitCode,
} from "../tasks/index.ts";
import type {
	BashExecutionResult,
	BashOperations,
	BashToolDetails,
	BashToolInput,
	BashToolOptions,
	BashToolOutput,
	TypeBoxAgentTool,
} from "../types.ts";
import type { ChangeTracker } from "./change-recorder.ts";
import { resolveShellBackend, type ShellRunner, type ShellSettings } from "./index.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const STRUCTURED_MAX_BYTES = 1024 * 1024;
const PREVIEW_BYTES = 6 * 1024;
const PREVIEW_LINES = 96;
const UPDATE_INTERVAL_MS = 100;

const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

const sessionParameters = Type.Object({
	...parameters.properties,
	timeout: Type.Optional(Type.Number({ description: "Deadline in seconds. Defaults to 600." })),
});
const backgroundParameters = Type.Object({
	...sessionParameters.properties,
	run_in_background: Type.Optional(
		Type.Boolean({ description: "Start as a background task and return its ID immediately." }),
	),
	description: Type.Optional(Type.String({ description: "Short label. Required when run_in_background is true." })),
	disable_timeout: Type.Optional(
		Type.Boolean({ description: "Run without a deadline. Applies only to background tasks." }),
	),
});

const quiet = {
	quiet: Type.Optional(
		Type.Boolean({
			description:
				"Return only ok on success and save the output to a file. Use it when you do not need the output. A failure returns the output as usual.",
		}),
	),
};
const quietParameters = Type.Object({ ...parameters.properties, ...quiet });
const quietSessionParameters = Type.Object({ ...sessionParameters.properties, ...quiet });
const quietBackgroundParameters = Type.Object({ ...backgroundParameters.properties, ...quiet });

const outputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	output_incomplete: Type.Optional(Type.Boolean()),
	descendants_may_be_running: Type.Optional(Type.Boolean()),
	descendants_stopped: Type.Optional(
		Type.Boolean({ description: "Processes that the command left running were stopped when it ended" }),
	),
	termination_error: Type.Optional(Type.String()),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

const backgroundOutputSchema = Type.Union([
	outputSchema,
	Type.Object({
		task_id: Type.String(),
		status: Type.Literal("running"),
		description: Type.String(),
		output: Type.String({ description: "Capped output so far" }),
		full_output_path: Type.Optional(Type.String()),
	}),
]);

type Details = BashToolDetails | undefined;
type ShellParameters =
	| typeof parameters
	| typeof backgroundParameters
	| typeof quietParameters
	| typeof quietBackgroundParameters;
type Definition = ToolDefinition<ShellParameters, Details>;
type Execute = Definition["execute"];

/** Direct callers receive a rejection, while the runtime can journal the captured output. */
export class ShellToolError extends Error {
	readonly result: Awaited<ReturnType<Execute>> & { details: BashToolDetails & { aborted?: true } };

	constructor(text: string, result: ShellToolError["result"], cause?: unknown) {
		super(text, { cause });
		this.name = "ShellToolError";
		this.result = result;
	}
}
export type ShellDefinition = Omit<Definition, "execute"> & {
	execute(
		toolCallId: string,
		input: BashToolInput,
		signal?: AbortSignal,
		onUpdate?: Parameters<Execute>[3],
		ctx?: ExtensionToolContext,
	): ReturnType<Execute>;
};

/** What a command gets before it runs: shell code in front of it, or variables. */
export interface ShellEnvironment {
	script?: string;
	env?: Readonly<Record<string, string>>;
}

export interface ShellSessionPolicy {
	tasks?: ShellTaskManager;
	/** The environment that hooks of this session set up. */
	environment?: (dialect: ToolName) => Promise<ShellEnvironment | undefined>;
	/** Starts recording the files that a foreground command changes; undefined when there is nothing to record. */
	trackChanges?: (command: string, cwd: string, signal?: AbortSignal) => Promise<ChangeTracker | undefined>;
}
export type ShellToolOptions = BashToolOptions &
	ShellSettings & { backend?: ShellRunner; session?: ShellSessionPolicy; secondaryPowerShell?: boolean };
export type ShellOperationsOptions = ShellSettings & { backend?: ShellRunner; agentDir?: string };

export const SHELL_GUIDELINES = [
	"You can inspect PI_* environment variables for current model and session details.",
] as const;
const QUIET_GUIDELINE =
	"Set `quiet: true` on every shell command whose output you do not need, such as installs, builds, moves, mkdir and git add or commit. Leave it off when you need to read the output, such as cat, grep, git diff or a test failure you must inspect.";
const SHELL_EDIT_GUIDELINE =
	"Make small, mechanical file changes with a short shell command or script (in bash for example sed or a heredoc) when that is simpler than edit or write. Prefer edit for exact or multi-line replacements that a shell command could get wrong.";

function timeoutInMilliseconds(seconds: number | undefined): number | undefined {
	if (seconds === undefined) return undefined;
	const ms = seconds * 1000;
	if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: expected a positive number of seconds up to ${MAX_TIMEOUT_MS / 1000}`);
	}
	return ms;
}

async function runLocal(
	child: OwnedProcess,
	onData: (data: Buffer, stream: OutputStream) => void | Promise<void>,
	timeout: number | undefined,
): Promise<BashExecutionResult> {
	const consumed = consumeOutput(child, onData).catch(async (error: unknown) => {
		try {
			await child.kill();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Shell output capture and process cleanup failed");
		}
		throw error;
	});
	const [outcome] = await Promise.all([child.done, consumed]);
	return localExecution(outcome, timeout);
}

function localExecution(outcome: ProcessOutcome, timeout: number | undefined): BashExecutionResult {
	if (outcome.kind === "spawn-error") throw outcome.error;
	if (outcome.kind === "aborted") throw new Error("aborted", { cause: outcome.terminationError });
	if (outcome.kind === "timeout") throw new Error(`timeout:${timeout}`, { cause: outcome.terminationError });
	const exitCode = shellExitCode(outcome);
	return {
		exitCode,
		...(outcome.drained ? {} : { outputIncomplete: true }),
		...(outcome.descendantsMayBeRunning ? { descendantsMayBeRunning: true } : {}),
		...(outcome.descendantsStopped ? { descendantsStopped: true } : {}),
		...(outcome.terminationError ? { terminationError: outcome.terminationError.message } : {}),
	};
}

type ToolName = "bash" | "powershell";

function backendForTool(name: ToolName, options: ShellOperationsOptions): Promise<ShellRunner> {
	if (options.backend) return Promise.resolve(options.backend);
	const settings: ShellSettings = { ...options };
	if (settings.shell === undefined && settings.shellPath === undefined) {
		settings.shell = name === "bash" ? "bash" : process.platform === "win32" ? undefined : "pwsh";
	}
	return resolveShellBackend(settings);
}

export function createLocalOperations(name: ToolName, options: ShellOperationsOptions = {}): BashOperations {
	let pending: Promise<ShellRunner> | undefined;
	return {
		async exec(command, cwd, { onData, signal, timeout, env }) {
			if (signal?.aborted) throw new Error("aborted");
			const timeoutMs = timeoutInMilliseconds(timeout);
			pending ??= backendForTool(name, options);
			const backend = await pending;
			return runLocal(
				await backend.run(command, {
					cwd,
					env: env ?? shellEnvironment(options.agentDir),
					signal,
					timeoutMs,
					afterDrain: "terminate",
				}),
				onData,
				timeout,
			);
		},
	};
}

function shellEnvironment(agentDir?: string) {
	const env = { ...process.env };
	if (!agentDir) return env;
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const bin = join(agentDir, "bin");
	const entries = env[pathKey]?.split(delimiter) ?? [];
	if (!entries.includes(bin)) env[pathKey] = [bin, ...entries].join(delimiter);
	return env;
}

function spawnContext(command: string, cwd: string, options: ShellToolOptions, ctx?: ExtensionToolContext) {
	const prefix = options.commandPrefix ?? (options.operations ? options.shellCommandPrefix : undefined);
	const env = shellEnvironment(options.agentDir);
	const metadata = {
		PI_SESSION_ID: ctx?.sessionManager.getSessionId(),
		PI_SESSION_FILE: ctx?.sessionManager.getSessionFile(),
		PI_PROVIDER: ctx?.model?.provider,
		PI_MODEL: ctx?.model?.id,
		PI_REASONING_LEVEL: ctx?.thinkingLevel,
	};
	for (const [key, value] of Object.entries(metadata)) {
		delete env[key];
		if (options.exposeSessionEnvironment !== false && value !== undefined) env[key] = value;
	}
	const context = { command: prefix ? `${prefix}\n${command}` : command, cwd: ctx?.cwd || cwd, env };
	return options.spawnHook ? options.spawnHook(context) : context;
}

function outputDetails(snapshot: OutputSnapshot): Details {
	if (!snapshot.truncation.truncated) return undefined;
	const file = snapshot.fullOutputFile;
	return {
		truncation: snapshot.truncation,
		...(file?.kind === "saved" ? { fullOutputPath: file.path } : {}),
		...(file?.error ? { fullOutputError: file.error } : {}),
	};
}

function truncationNotice(snapshot: OutputSnapshot): string {
	const truncation = snapshot.truncation;
	const file = snapshot.fullOutputFile;
	const location =
		file?.kind === "saved"
			? `Full output: ${file.path}${file.error ? ` (${file.error})` : ""}`
			: `Could not save the full output${file ? `: ${file.error}` : ""}`;
	if (snapshot.headAndTail) return `[Condensed shell output. ${location}]`;
	const start = truncation.totalLines - truncation.outputLines + 1;
	const limit = truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : "";
	const shown = truncation.lastLinePartial
		? `Showing last ${formatSize(truncation.outputBytes)} starting at line ${start}`
		: `Showing lines ${start}-${truncation.totalLines} of ${truncation.totalLines}${limit}`;
	return `[${shown}. ${location}]`;
}

function shellOutput(snapshot: OutputSnapshot, text: string) {
	const details = outputDetails(snapshot);
	const content = [{ type: "text" as const, text }];
	if (!details) return { content, details };
	content.push({ type: "text", text: truncationNotice(snapshot) });
	return { content, details: { ...details, truncationNoticeIndex: 1 } };
}

function shellFailure(
	snapshot: OutputSnapshot,
	output: string,
	status: string,
	options?: { cause?: unknown; aborted?: boolean },
) {
	const { content, details } = shellOutput(snapshot, withStatus(output, status));
	const notice = content[1]?.text;
	return new ShellToolError(
		withStatus(notice ? withStatus(output, notice) : output, status),
		{
			content,
			details: { ...details, ...(options?.aborted ? { aborted: true } : {}) },
			isError: true,
		},
		options?.cause,
	);
}

function metadata(name: ToolName, cwd: string, options: ShellToolOptions, backend?: ShellRunner) {
	const dialect = backend?.dialect;
	const legacy = dialect === "powershell";
	const shellName =
		dialect === "bash"
			? /(?:^|[/\\])sh(?:\.exe)?$/i.test(backend?.executable ?? "")
				? "sh"
				: "bash"
			: legacy
				? "Windows PowerShell"
				: name === "powershell" || dialect === "pwsh"
					? "PowerShell"
					: "bash";
	const version = backend?.version
		? ` ${backend.version === "unknown" ? "(version unavailable)" : backend.version}`
		: "";
	const advice =
		legacy || (name === "powershell" && !backend?.version && !backend?.executable)
			? " For compatibility with Windows PowerShell 5.1, avoid PowerShell 7-only syntax. Unix command names can be aliases for cmdlets. Use -LiteralPath for paths and exit $LASTEXITCODE immediately after a native command when its exact exit code is needed."
			: name === "powershell"
				? " Use exit $LASTEXITCODE immediately after a native command to preserve its exact status in a compound statement."
				: "";
	const tasks = options.session?.tasks;
	const deadline = options.session
		? `Foreground commands default to a ${DEFAULT_SHELL_TIMEOUT}s deadline and allow up to ${MAX_FOREGROUND_TIMEOUT}s. ${
				tasks
					? "A foreground command that reaches its deadline is moved to the background and reports itself when it finishes."
					: "A foreground command that reaches its deadline is stopped. Background execution is not available here. Do not set `run_in_background`."
			}`
		: "The optional timeout is in seconds.";
	const background = tasks
		? `\n\nWith \`run_in_background\` the command starts as a task and returns its ID immediately. A short \`description\` is required. Background commands default to ${DEFAULT_SHELL_TIMEOUT}s and allow up to ${MAX_BACKGROUND_TIMEOUT}s, or no deadline with \`disable_timeout\`. Use this for builds, tests, watchers and servers. Processes that a command leaves running with \`&\` or \`nohup\` are stopped when it ends. The result arrives on its own. Keep working or end your turn instead of polling task_output. Use task_stop only to cancel.`
		: "";
	const preview = options.shellPreview
		? `head and tail, capped at ${PREVIEW_LINES} lines or ${PREVIEW_BYTES / 1024}KB for foreground commands. Long output is condensed.`
		: `tail, capped at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`;
	const role =
		name === "powershell" && options.secondaryPowerShell
			? "Bash is the primary shell. Use PowerShell only for tasks bash cannot do on Windows, such as accessing the registry, managing services, or using Windows-only cmdlets and .NET APIs."
			: undefined;
	return {
		name,
		label: name,
		description: `Execute a command in ${shellName}${version} with working directory ${cwd}. The shell is non-interactive and profile-free, and stdin is closed. ${deadline} Returns the combined stdout and stderr ${preview} If truncated, full output is saved to a temporary file.${role ? ` ${role}` : ""}${advice}${background}${options.quietShell ? " With `quiet` a successful foreground command returns only ok and its output is saved to a temporary file." : ""}`,
		promptSnippet:
			name === "bash" ? "Execute bash commands (ls, grep, find, etc.)" : (role ?? "Execute PowerShell commands"),
		promptGuidelines: guidelines(options),
		parameters: shellParameters(options),
		outputSchema: tasks ? backgroundOutputSchema : outputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" } as const,
	};
}

function guidelines(options: ShellToolOptions): string[] | undefined {
	const list = [
		...(options.exposeSessionEnvironment === false ? [] : SHELL_GUIDELINES),
		...(options.quietShell ? [QUIET_GUIDELINE] : []),
		...(options.shellEdits ? [SHELL_EDIT_GUIDELINE] : []),
	];
	return list.length ? list : undefined;
}

function shellParameters(options: ShellToolOptions): ShellParameters {
	const tasks = options.session?.tasks;
	if (options.quietShell)
		return tasks ? quietBackgroundParameters : options.session ? quietSessionParameters : quietParameters;
	return tasks ? backgroundParameters : options.session ? sessionParameters : parameters;
}

/** A quiet success keeps the model input to one line; the saved file holds the output if it is needed after all. */
function quietText(snapshot: OutputSnapshot): string | undefined {
	if (!snapshot.truncation.totalBytes) return "ok";
	const file = snapshot.fullOutputFile;
	if (file?.kind !== "saved" || file.error) return undefined;
	const lines = snapshot.truncation.totalLines;
	return `ok (${lines} ${lines === 1 ? "line" : "lines"} of output saved to ${file.path})`;
}

function withStatus(text: string, status: string): string {
	return text ? `${text}\n\n${status}` : status;
}

function define(
	name: ToolName,
	cwd: string,
	options: ShellToolOptions,
	backend: ShellRunner | undefined,
): ShellDefinition {
	return {
		...metadata(name, cwd, options, backend),
		async execute(...[, input, signal, onUpdate, ctx]) {
			const prepare = options.operations ? undefined : options.session?.environment;
			const dialect = (backend?.dialect ?? name) === "bash" ? "bash" : "powershell";
			const prepared = prepare ? await prepare(dialect) : undefined;
			const command = prepared?.script ? `${prepared.script}\n${input.command}` : input.command;
			const base = spawnContext(command, cwd, options, ctx);
			const spawn = prepared?.env ? { ...base, env: { ...base.env, ...prepared.env } } : base;
			const tracked = input.run_in_background || options.operations ? undefined : options.session?.trackChanges;
			const tracker = tracked ? await tracked(input.command, spawn.cwd, signal) : undefined;
			try {
				const result = await runCommand(name, options, backend, input, spawn, signal, onUpdate);
				// A command that moved to the background still runs, so its changes are not known yet.
				const fileChanges = result.details?.taskId ? undefined : await tracker?.finish(signal);
				return fileChanges ? { ...result, details: { ...result.details, fileChanges } } : result;
			} catch (error) {
				const fileChanges = error instanceof ShellToolError ? await tracker?.finish(signal) : undefined;
				if (fileChanges && error instanceof ShellToolError) error.result.details.fileChanges = fileChanges;
				throw error;
			} finally {
				tracker?.cancel();
			}
		},
	};
}

async function runCommand(
	name: ToolName,
	options: ShellToolOptions,
	backend: ShellRunner | undefined,
	input: BashToolInput,
	spawn: ReturnType<typeof spawnContext>,
	signal: AbortSignal | undefined,
	onUpdate: Parameters<Execute>[3],
): ReturnType<Execute> {
	const { command, run_in_background: background = false, disable_timeout: noDeadline = false } = input;
	const tasks = options.operations ? undefined : options.session?.tasks;
	if (background && !tasks) throw new Error("Background execution is not available here.");
	const description = input.description?.trim();
	if (background && !description) {
		throw new Error("`description` is required when starting a command in the background.");
	}
	const max = background ? MAX_BACKGROUND_TIMEOUT : MAX_FOREGROUND_TIMEOUT;
	const timeout =
		options.session && !options.operations ? Math.min(input.timeout ?? DEFAULT_SHELL_TIMEOUT, max) : input.timeout;
	if (input.timeout !== undefined && !Number.isFinite(input.timeout)) {
		throw new Error("Invalid timeout: expected a finite number of seconds");
	}
	const timeoutMs = timeoutInMilliseconds(timeout);
	const output = new OutputAccumulator({
		...(options.shellPreview && !background
			? { compactPreview: true, maxLines: PREVIEW_LINES, maxBytes: PREVIEW_BYTES }
			: {}),
		tempFilePrefix: `notagent-lite-${name}`,
		structuredMaxBytes: background ? undefined : STRUCTURED_MAX_BYTES,
	});
	const quietRun = options.quietShell === true && input.quiet === true && !background;
	if (quietRun) await output.saveFullOutput();
	const started = performance.now();
	let lastUpdate = -Infinity;
	let dirty = false;
	const emit = () => {
		if (!onUpdate || !dirty) return;
		dirty = false;
		lastUpdate = performance.now();
		const snapshot = output.snapshot();
		onUpdate({ content: [{ type: "text", text: snapshot.content }], details: outputDetails(snapshot) });
	};
	const onOutput = () => {
		dirty = true;
		if (performance.now() - lastUpdate >= UPDATE_INTERVAL_MS) emit();
	};
	const onData = (data: Buffer, stream?: OutputStream) => {
		const write = output.append(data, stream);
		onOutput();
		return write;
	};

	onUpdate?.({ content: [], details: undefined });
	let execution: BashExecutionResult;
	try {
		if (signal?.aborted) throw new Error("aborted");
		if (options.operations) {
			execution = await options.operations.exec(spawn.command, spawn.cwd, {
				onData,
				timeout,
				signal,
				env: spawn.env,
			});
		} else if (backend && tasks) {
			const release = await tasks.run({
				backend,
				shell: spawn,
				command,
				description: description || command.trim().split(/\r?\n/, 1)[0]?.slice(0, 120) || name,
				background,
				timeoutMs: background && noDeadline ? undefined : timeoutMs,
				signal,
				output,
				onOutput,
			});
			if (release.kind === "detached") return renderDetachedResult(release);
			execution = localExecution(release.outcome, timeout);
		} else if (backend) {
			execution = await runLocal(
				await backend.run(spawn.command, {
					cwd: spawn.cwd,
					env: spawn.env,
					signal,
					timeoutMs,
					afterDrain: "terminate",
				}),
				onData,
				timeout,
			);
		} else {
			throw new Error(`No shell backend configured for ${name}`);
		}
	} catch (error) {
		await output.finish();
		emit();
		const snapshot = output.finalSnapshot();
		if (error instanceof Error && error.message === "aborted") {
			throw shellFailure(snapshot, snapshot.content, "Command aborted", { cause: error.cause, aborted: true });
		}
		if (error instanceof Error && error.message.startsWith("timeout:")) {
			throw shellFailure(snapshot, snapshot.content, `Command timed out after ${error.message.slice(8)} seconds`, {
				cause: error.cause,
			});
		}
		throw error;
	}
	await output.finish();
	emit();
	const snapshot = output.finalSnapshot();
	const { exitCode, outputIncomplete, descendantsMayBeRunning, descendantsStopped, terminationError } = execution;
	let text = snapshot.content || "(no output)";
	if (outputIncomplete) {
		text = withStatus(
			text,
			`[Output was cut off because a descendant kept a pipe open.${descendantsStopped ? "" : " A descendant may still be running."}]`,
		);
	}
	if (descendantsStopped) {
		text = withStatus(
			text,
			`[Processes that the command left running were stopped when it ended.${tasks ? " To keep a process running, start it with run_in_background, without & or nohup." : ""}]`,
		);
	}
	if (terminationError) text = withStatus(text, `[Process cleanup failed: ${terminationError}]`);
	const cleanup = {
		...(outputIncomplete ? { outputIncomplete } : {}),
		...(descendantsMayBeRunning ? { descendantsMayBeRunning } : {}),
		...(descendantsStopped ? { descendantsStopped } : {}),
		...(terminationError ? { terminationError } : {}),
	};
	if (exitCode === null) {
		throw shellFailure(snapshot, text, "Command terminated without an exit code");
	}
	const quietResult =
		quietRun && exitCode === 0 && !outputIncomplete && !descendantsStopped && !terminationError
			? quietText(snapshot)
			: undefined;
	const { content, details } = quietResult
		? { content: [{ type: "text" as const, text: quietResult }], details: undefined }
		: shellOutput(snapshot, exitCode === 0 ? text : withStatus(text, `Command exited with code ${exitCode}`));

	const full = output.readFullOutput();
	const file = snapshot.fullOutputFile;
	const structuredContent: BashToolOutput = {
		output: full.content,
		truncated: full.truncated,
		...(outputIncomplete ? { output_incomplete: true } : {}),
		...(descendantsMayBeRunning ? { descendants_may_be_running: true } : {}),
		...(descendantsStopped ? { descendants_stopped: true } : {}),
		...(terminationError ? { termination_error: terminationError } : {}),
		...(full.truncated && file?.kind === "saved" ? { full_output_path: file.path } : {}),
		...(full.truncated && file?.error ? { full_output_error: file.error } : {}),
		exit_code: exitCode,
		wall_time_seconds: Math.round((performance.now() - started) / 100) / 10,
	};
	return {
		content,
		details: details || Object.keys(cleanup).length ? { ...details, ...cleanup } : undefined,
		structuredContent,
		...(exitCode !== 0 ? { isError: true } : {}),
	};
}

export type ResolvedShellToolOptions = ShellToolOptions & ({ backend: ShellRunner } | { operations: BashOperations });

export function createShellToolDefinition(
	name: ToolName,
	cwd: string,
	options: ResolvedShellToolOptions,
): ShellDefinition;
export function createShellToolDefinition(
	name: ToolName,
	cwd: string,
	options?: ShellToolOptions,
): ShellDefinition | Promise<ShellDefinition>;
export function createShellToolDefinition(name: ToolName, cwd: string, options: ShellToolOptions = {}) {
	if (options.backend || options.operations) return define(name, cwd, options, options.backend);
	return backendForTool(name, options).then((backend) => define(name, cwd, options, backend));
}

export function createShellTool(
	name: ToolName,
	cwd: string,
	options: ShellToolOptions = {},
): TypeBoxAgentTool<ShellParameters, Details> & { promptSnippet: string; promptGuidelines?: string[] } {
	let pending: Promise<ShellDefinition> | undefined;
	return {
		...metadata(name, cwd, options, options.backend),
		async execute(toolCallId, input, signal, onUpdate) {
			pending ??= Promise.resolve(createShellToolDefinition(name, cwd, options));
			const definition = await pending;
			return definition.execute(toolCallId, input, signal, onUpdate);
		},
	};
}
