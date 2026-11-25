import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { BashOperations } from "../tools/index.ts";
import { consumeOutput, OutputAccumulator, type OutputStream } from "../tools/output/index.ts";
import type { Generation } from "./generation.ts";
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
	const override = await generation.extensions.emitUserBash({
		type: "user_bash",
		command,
		cwd: generation.cwd,
		excludeFromContext: options.excludeFromContext === true,
	});
	if (override?.result) return override.result;
	const operations = override?.operations ?? options.operations;
	const output = new OutputAccumulator({ tempFilePrefix: "bpi-user-shell" });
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
			if (operations) {
				const execution = await operations.exec(command, generation.cwd, { signal, onData });
				exitCode = execution.exitCode ?? undefined;
				outputIncomplete = execution.outputIncomplete === true;
				cleanupError = execution.terminationError;
				descendantsMayBeRunning = execution.descendantsMayBeRunning === true;
			} else {
				const child = generation.dependencies.shell.run(command, {
					cwd: generation.cwd,
					signal,
					afterDrain: "terminate",
				});
				const drain = consumeOutput(child, onData).catch(async (error: unknown) => {
					await child.kill();
					throw error;
				});
				const [outcome] = await Promise.all([child.done, drain]);
				if (outcome.kind === "spawn-error") throw outcome.error;
				interrupted = outcome.kind === "aborted";
				timedOut = outcome.kind === "timeout";
				outputIncomplete = outcome.drained === false;
				cleanupError = outcome.terminationError?.message;
				descendantsMayBeRunning = outcome.descendantsMayBeRunning === true;
				if (outcome.kind === "exited") exitCode = outcome.code;
				if (outcome.kind === "signaled") exitCode = 128 + (constants.signals[outcome.signal] ?? 0);
			}
		}
	} catch (error) {
		if (!signal.aborted) throw error;
		if (!(error instanceof Error && error.message === "aborted"))
			generation.events.emit({ type: "observer_error", error });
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
