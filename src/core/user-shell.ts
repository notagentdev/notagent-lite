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

function sanitize(text: string): string {
	return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "");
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
					const child = await backend.run(command, options);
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
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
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
		publish(sanitize(decoders[stream].write(data)));
		return output.append(data, stream);
	};
	let exitCode: number | undefined;
	let interrupted = false;
	let timedOut = false;
	let outputIncomplete = false;
	let descendantsMayBeRunning = false;
	let cleanupError: string | undefined;
	try {
		if (!signal.aborted) {
			const execution = await operations.exec(command, generation.cwd, { signal, onData });
			exitCode = execution.exitCode ?? undefined;
			outputIncomplete = execution.outputIncomplete === true;
			cleanupError = execution.terminationError;
			descendantsMayBeRunning = execution.descendantsMayBeRunning === true;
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
		publish(sanitize(decoders.stdout.end() + decoders.stderr.end()));
		await output.finish();
	}
	const { content, truncation, fullOutputFile } = output.snapshot();
	return {
		output: [
			sanitize(content),
			...(timedOut ? ["[Command timed out.]"] : []),
			...(outputIncomplete ? ["[Output was cut off before all pipes closed.]"] : []),
			...(descendantsMayBeRunning ? ["[Descendant processes may still be running.]"] : []),
			...(cleanupError ? [`[Process cleanup failed: ${cleanupError}]`] : []),
		]
			.filter(Boolean)
			.join("\n"),
		exitCode,
		cancelled: signal.aborted || interrupted,
		truncated: truncation.truncated || outputIncomplete,
		fullOutputPath: fullOutputFile?.kind === "saved" ? fullOutputFile.path : undefined,
		fullOutputError: fullOutputFile?.kind === "failed" ? fullOutputFile.error : undefined,
	};
}
