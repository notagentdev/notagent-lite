import { StringDecoder } from "node:string_decoder";
import type { OwnedProcess } from "../process/index.ts";
import {
	type BashOperations,
	createLocalBashOperations,
	OutputAccumulator,
	type OutputStream,
} from "../tools/index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import type { BashResult } from "./types.ts";

export interface UserShellOptions {
	excludeFromContext?: boolean;
	id?: string;
	operations?: BashOperations;
}

/** CSI sequences, strings such as OSC titles and hyperlinks, other escape sequences, then single control characters. */
const TERMINAL_CONTROLS =
	/\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]|[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g;
const OPEN_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/;
const MAX_OPEN_SEQUENCE = 8192;

function sanitize(text: string): string {
	return text.replace(TERMINAL_CONTROLS, "");
}

/** Sanitizes a stream in chunks. A sequence that a chunk cuts off waits for the next one. */
function createSanitizer() {
	const decoder = new StringDecoder("utf8");
	let open = "";
	return {
		write(data: Buffer): string {
			const text = open + decoder.write(data);
			const start = OPEN_SEQUENCE.exec(text)?.index ?? text.length;
			const end = text.length - start > MAX_OPEN_SEQUENCE ? text.length : start;
			open = text.slice(end);
			return sanitize(text.slice(0, end));
		},
		end: () => sanitize(open + decoder.end()),
	};
}

export async function userShell(
	generation: Generation,
	command: string,
	signal: AbortSignal,
	options: UserShellOptions,
	onChunk?: (chunk: string) => void,
): Promise<BashResult> {
	const override = await awaitPolicy(
		() =>
			generation.extensions.emitUserBash({
				type: "user_bash",
				command,
				cwd: generation.cwd,
				excludeFromContext: options.excludeFromContext === true,
			}),
		signal,
	).catch((error: unknown) => {
		if (!signal.aborted) throw error;
	});
	if (override?.result) return override.result;
	const backend = generation.dependencies.shell;
	let localOutcome: Awaited<OwnedProcess["done"]> | undefined;
	const operations =
		override?.operations ??
		options.operations ??
		createLocalBashOperations({
			backend: {
				...backend,
				async run(command, options) {
					const dialect = backend.dialect === "bash" ? "bash" : "powershell";
					const prepared = await generation.claude.shellEnvironment(dialect);
					const child = await backend.run(prepared?.script ? `${prepared.script}\n${command}` : command, {
						...options,
						env: prepared?.env ? { ...options.env, ...prepared.env } : options.env,
					});
					void child.done.then(
						(outcome) => {
							localOutcome = outcome;
						},
						() => undefined,
					);
					return child;
				},
			},
		});
	const output = new OutputAccumulator({ tempFilePrefix: "notagent-lite-user-shell" });
	const live = { stdout: createSanitizer(), stderr: createSanitizer() };
	function publish(delta: string): void {
		if (!delta) return;
		generation.events.emit({ type: "bash_execution_update", id: options.id, delta });
		try {
			generation.detach(Promise.resolve(onChunk?.(delta)));
		} catch (error) {
			generation.events.emit({ type: "observer_error", error });
		}
	}
	const onData = (data: Buffer, stream: OutputStream = "stdout") => {
		publish(live[stream].write(data));
		return output.append(data, stream);
	};
	let exitCode: number | undefined;
	let interrupted = false;
	let timedOut = false;
	let outputIncomplete = false;
	let descendantsMayBeRunning = false;
	let descendantsStopped = false;
	let cleanupError: string | undefined;
	try {
		if (!signal.aborted) {
			const execution = await operations.exec(command, generation.cwd, { signal, onData });
			exitCode = execution.exitCode ?? undefined;
			outputIncomplete = execution.outputIncomplete === true;
			cleanupError = execution.terminationError;
			descendantsMayBeRunning = execution.descendantsMayBeRunning === true;
			descendantsStopped = execution.descendantsStopped === true;
		}
	} catch (error) {
		// Local operations report cancellation as a rejection. The owned process retains pipe
		// and cleanup information that is only included in the result for completed commands.
		const outcome = localOutcome;
		interrupted = outcome?.kind === "aborted";
		timedOut = outcome?.kind === "timeout";
		if (!signal.aborted && !interrupted && !timedOut) throw error;
		if (outcome?.kind === "aborted" || outcome?.kind === "timeout") {
			outputIncomplete = outcome?.drained === false;
			cleanupError = outcome?.terminationError?.message;
			descendantsMayBeRunning = outcome?.descendantsMayBeRunning === true;
		}
		if (error instanceof AggregateError || (!interrupted && !timedOut && error !== signal.reason)) {
			generation.events.emit({ type: "observer_error", error });
		}
	} finally {
		publish(live.stdout.end() + live.stderr.end());
		await output.finish();
	}
	const { content, truncation, fullOutputFile } = output.snapshot();
	return {
		output: [
			sanitize(content),
			...(timedOut ? ["[Command timed out.]"] : []),
			...(outputIncomplete ? ["[Output was cut off before all pipes closed.]"] : []),
			...(descendantsMayBeRunning ? ["[Descendant processes may still be running.]"] : []),
			...(descendantsStopped ? ["[Processes that the command left running were stopped.]"] : []),
			...(cleanupError ? [`[Process cleanup failed: ${cleanupError}]`] : []),
		]
			.filter(Boolean)
			.join("\n"),
		exitCode,
		cancelled: signal.aborted || interrupted,
		truncated: truncation.truncated || outputIncomplete,
		fullOutputPath: fullOutputFile?.kind === "saved" ? fullOutputFile.path : undefined,
		fullOutputError: fullOutputFile?.error,
	};
}
