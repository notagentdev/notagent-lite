import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import { Type } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "../../extensions/index.ts";
import type { OwnedProcess } from "../../process/index.ts";
import {
	consumeOutput,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	OutputAccumulator,
	type OutputSnapshot,
	type OutputStream,
} from "../output/index.ts";
import type {
	BashExecutionResult,
	BashOperations,
	BashToolDetails,
	BashToolInput,
	BashToolOptions,
	BashToolOutput,
	TypeBoxAgentTool,
} from "../types.ts";
import { resolveShellBackend, type ShellRunner, type ShellSettings } from "./index.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const STRUCTURED_MAX_BYTES = 1024 * 1024;
const UPDATE_INTERVAL_MS = 100;

const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

const outputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	output_incomplete: Type.Optional(Type.Boolean()),
	descendants_may_be_running: Type.Optional(Type.Boolean()),
	termination_error: Type.Optional(Type.String()),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

type Details = BashToolDetails | undefined;
type Definition = ToolDefinition<typeof parameters, Details>;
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

export type ShellToolOptions = BashToolOptions & ShellSettings & { backend?: ShellRunner };
export type ShellOperationsOptions = ShellSettings & { backend?: ShellRunner; agentDir?: string };

export const SHELL_GUIDELINES = [
	"You can inspect PI_* environment variables for current model and session details.",
] as const;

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
	if (outcome.kind === "spawn-error") throw outcome.error;
	if (outcome.kind === "aborted") throw new Error("aborted", { cause: outcome.terminationError });
	if (outcome.kind === "timeout") throw new Error(`timeout:${timeout}`, { cause: outcome.terminationError });
	const exitCode = outcome.kind === "exited" ? outcome.code : 128 + (osConstants.signals[outcome.signal] ?? 0);
	return {
		exitCode,
		...(outcome.drained ? {} : { outputIncomplete: true }),
		...(outcome.descendantsMayBeRunning ? { descendantsMayBeRunning: true } : {}),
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
		...(file?.kind === "failed" ? { fullOutputError: file.error } : {}),
	};
}

function truncationNotice(snapshot: OutputSnapshot): string {
	const truncation = snapshot.truncation;
	const file = snapshot.fullOutputFile;
	const location =
		file?.kind === "saved"
			? `Full output: ${file.path}`
			: `Could not save the full output${file ? `: ${file.error}` : ""}`;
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
	return {
		name,
		label: name,
		description: `Execute a command in ${shellName}${version} with working directory ${cwd}. The shell is non-interactive and profile-free, and stdin is closed. The optional timeout is in seconds. Returns the combined stdout and stderr tail, capped at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. If truncated, full output is saved to a temporary file.${advice}`,
		promptSnippet: name === "bash" ? "Execute bash commands (ls, grep, find, etc.)" : "Execute PowerShell commands",
		promptGuidelines: options.exposeSessionEnvironment === false ? undefined : [...SHELL_GUIDELINES],
		parameters,
		outputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" } as const,
	};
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
		async execute(toolCallId, { command, timeout }, signal?, onUpdate?, ctx?) {
			const timeoutMs = timeoutInMilliseconds(timeout);
			const spawn = spawnContext(command, cwd, options, ctx);
			const output = new OutputAccumulator({
				tempFilePrefix: `notagent-lite-${name}`,
				structuredMaxBytes: STRUCTURED_MAX_BYTES,
			});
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
			const onData = (data: Buffer, stream?: OutputStream) => {
				const write = output.append(data, stream);
				dirty = true;
				if (performance.now() - lastUpdate >= UPDATE_INTERVAL_MS) emit();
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
				const snapshot = output.snapshot();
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
			const snapshot = output.snapshot();
			const { exitCode, outputIncomplete, descendantsMayBeRunning, terminationError } = execution;
			let text = snapshot.content || "(no output)";
			if (outputIncomplete) {
				text = withStatus(
					text,
					"[Output was cut off because a descendant kept a pipe open. A descendant may still be running.]",
				);
			}
			if (terminationError) text = withStatus(text, `[Process cleanup failed: ${terminationError}]`);
			const cleanup = {
				...(outputIncomplete ? { outputIncomplete } : {}),
				...(descendantsMayBeRunning ? { descendantsMayBeRunning } : {}),
				...(terminationError ? { terminationError } : {}),
			};
			if (exitCode === null) {
				throw shellFailure(snapshot, text, "Command terminated without an exit code");
			}
			const { content, details } = shellOutput(
				snapshot,
				exitCode === 0 ? text : withStatus(text, `Command exited with code ${exitCode}`),
			);

			const full = output.readFullOutput();
			const file = snapshot.fullOutputFile;
			const structuredContent: BashToolOutput = {
				output: full.content,
				truncated: full.truncated,
				...(outputIncomplete ? { output_incomplete: true } : {}),
				...(descendantsMayBeRunning ? { descendants_may_be_running: true } : {}),
				...(terminationError ? { termination_error: terminationError } : {}),
				...(full.truncated && file?.kind === "saved" ? { full_output_path: file.path } : {}),
				...(full.truncated && file?.kind === "failed" ? { full_output_error: file.error } : {}),
				exit_code: exitCode,
				wall_time_seconds: Math.round((performance.now() - started) / 100) / 10,
			};
			return {
				content,
				details: details || Object.keys(cleanup).length ? { ...details, ...cleanup } : undefined,
				structuredContent,
				...(exitCode !== 0 ? { isError: true } : {}),
			};
		},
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
): TypeBoxAgentTool<typeof parameters, Details> & { promptSnippet: string; promptGuidelines?: string[] } {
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
