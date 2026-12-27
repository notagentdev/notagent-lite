import { constants as bufferConstants } from "node:buffer";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { exitStatus, type ProcessCleanup, type ProcessExit, type ProcessOutcome, validDeadline } from "./outcome.ts";
import { type ProcessHost, processHost, terminateTree } from "./terminate.ts";

export { InvalidBrowserUrlError, openBrowser } from "./open-browser.ts";
export type { ProcessOutcome } from "./outcome.ts";
export { type OwnedStdioProcess, type SpawnOwnedStdioOptions, type StdioStop, spawnOwnedStdio } from "./stdio.ts";
export { type ProcessHost, processHost, type SpawnProcess } from "./terminate.ts";

export interface SpawnOwnedOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	/** Text written to stdin before closing it. Omit to ignore stdin. */
	stdin?: string;
	/** Aborting terminates the process tree. */
	signal?: AbortSignal;
	/** Execution limit, from spawn to root exit. Omit for no limit. */
	timeoutMs?: number;
	/** Post-exit limit for draining inherited output pipes. Defaults to 2000 ms. */
	drainMs?: number;
	/** Leave descendants running by default, or terminate the owned tree before cutting off the pipes. */
	afterDrain?: "abandon" | "terminate";
	/** Join the root on termination, and on POSIX clean up the group after a normal pipe close. */
	ownTreeUntilExit?: boolean;
}

export interface OwnedProcess {
	readonly pid: number | undefined;
	readonly stdout: NodeJS.ReadableStream;
	readonly stderr: NodeJS.ReadableStream;
	/** Settles once after exit and drain or termination. Never rejects. */
	readonly done: Promise<ProcessOutcome>;
	/** Terminates the process tree and waits for the termination attempt. Idempotent. */
	kill(): Promise<void>;
}

export function finishedProcess(outcome: ProcessOutcome): OwnedProcess {
	return {
		pid: undefined,
		stdout: new PassThrough().end(),
		stderr: new PassThrough().end(),
		done: Promise.resolve(outcome),
		kill: () => Promise.resolve(),
	};
}

/**
 * On Windows, tree termination requires a live root process because Node has no Job Object support.
 * If the root has exited and descendants still hold pipes at cutoff, the pipes close and descendants may continue running.
 */
export function spawnOwned(
	command: string,
	args: readonly string[],
	options: SpawnOwnedOptions,
	host: ProcessHost = processHost,
): OwnedProcess {
	if (options.signal?.aborted) return finishedProcess({ kind: "aborted" });
	if (!validDeadline(options.timeoutMs) || !validDeadline(options.drainMs)) {
		return finishedProcess({ kind: "spawn-error", error: new RangeError("Invalid process deadline") });
	}

	try {
		const child = host.spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			detached: host.platform !== "win32",
			windowsHide: true,
		});
		const { pid, stdout, stderr } = child;
		if (!stdout || !stderr) throw new Error("Could not open child output pipes");
		const completion = Promise.withResolvers<ProcessOutcome>();
		const rootExited = options.ownTreeUntilExit ? Promise.withResolvers<void>() : undefined;
		let exit: ProcessExit | undefined;
		let timeout: NodeJS.Timeout | undefined;
		let drain: NodeJS.Timeout | undefined;
		let settled = false;
		let termination: Promise<void> | undefined;

		function abandonPipes() {
			child.stdin?.destroy();
			child.stdout?.destroy();
			child.stderr?.destroy();
		}

		function finish(outcome: ProcessOutcome) {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			clearTimeout(drain);
			options.signal?.removeEventListener("abort", abort);
			completion.resolve(outcome);
		}

		async function joinRoot() {
			if (!rootExited || exit) return;
			let deadline: NodeJS.Timeout | undefined;
			try {
				await Promise.race([
					rootExited.promise,
					new Promise<never>((...[, reject]) => {
						deadline = setTimeout(() => reject(new Error("Shell process did not exit after termination")), 1000);
					}),
				]);
			} finally {
				clearTimeout(deadline);
			}
		}

		function terminate(outcome: ProcessOutcome): Promise<void> {
			if (termination) return termination;
			if (settled) return Promise.resolve();
			clearTimeout(timeout);
			clearTimeout(drain);
			termination = (async () => {
				const windowsRootGone = host.platform === "win32" && exit !== undefined;
				const cleanup: ProcessCleanup = windowsRootGone ? { descendantsMayBeRunning: true } : {};
				try {
					if (pid !== undefined && !windowsRootGone) {
						const tree = await terminateTree(pid, host);
						if (tree === "unknown") cleanup.descendantsMayBeRunning = true;
						else if (tree === "terminated" && (outcome.kind === "exited" || outcome.kind === "signaled"))
							cleanup.descendantsStopped = true;
						await joinRoot();
					}
				} catch (error) {
					cleanup.terminationError = new Error(`Process tree termination failed (${outcome.kind}): ${String(error)}`, {
						cause: error,
					});
					cleanup.descendantsMayBeRunning = true;
					child.unref();
				} finally {
					abandonPipes();
					if (outcome.kind === "spawn-error") {
						const error = cleanup.terminationError
							? new AggregateError([outcome.error, cleanup.terminationError], outcome.error.message)
							: outcome.error;
						finish({ kind: "spawn-error", error });
					} else if (cleanup.descendantsMayBeRunning && (outcome.kind === "aborted" || outcome.kind === "timeout")) {
						finish({ ...outcome, ...cleanup, drained: false });
					} else {
						finish({ ...outcome, ...cleanup });
					}
				}
				if (cleanup.terminationError) throw cleanup.terminationError;
			})();
			return termination;
		}

		function abort() {
			void terminate({ kind: "aborted" }).catch(() => completion.promise);
		}

		function streamError(error: Error) {
			if (settled || termination) return;
			void terminate({ kind: "spawn-error", error }).catch(() => completion.promise);
		}

		function finishDrain(status: ProcessExit) {
			const outcome = { ...status, drained: false, descendantsMayBeRunning: true };
			if (options.afterDrain === "terminate") {
				void terminate({ ...status, drained: false }).catch(() => completion.promise);
			} else {
				abandonPipes();
				finish(outcome);
			}
		}

		child.once("error", (error) => {
			rootExited?.resolve();
			if (!termination) finish({ kind: "spawn-error", error });
			abandonPipes();
		});
		stdout.on("error", streamError);
		stderr.on("error", streamError);
		child.once("exit", (code, signal) => {
			const status = exitStatus(code, signal);
			exit = status;
			rootExited?.resolve();
			clearTimeout(timeout);
			if (termination || settled) return;
			drain = setTimeout(() => finishDrain(status), options.drainMs ?? 2000);
		});
		child.once("close", (code, signal) => {
			rootExited?.resolve();
			if (termination || settled) return;
			const outcome = { ...(exit ?? exitStatus(code, signal)), drained: true };
			if (options.ownTreeUntilExit && host.platform !== "win32" && exit) {
				void terminate(outcome).catch(() => completion.promise);
			} else {
				finish(outcome);
			}
		});

		if (options.stdin !== undefined && child.stdin) {
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				// A child is allowed to exit or stop reading without consuming all input.
				if (
					error.code !== "EPIPE" &&
					error.code !== "ECONNRESET" &&
					error.code !== "ERR_STREAM_DESTROYED" &&
					!(host.platform === "win32" && error.code === "EOF")
				) {
					streamError(error);
				}
			});
			child.stdin.end(options.stdin, "utf8");
		}
		if (options.timeoutMs !== undefined) {
			timeout = setTimeout(() => {
				void terminate({ kind: "timeout" }).catch(() => completion.promise);
			}, options.timeoutMs);
		}
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();

		return { pid, stdout, stderr, done: completion.promise, kill: () => terminate({ kind: "aborted" }) };
	} catch (error) {
		return finishedProcess({ kind: "spawn-error", error: error instanceof Error ? error : new Error(String(error)) });
	}
}

export interface CapturedProcess {
	stdout: string;
	stderr: string;
	truncated: boolean;
	outcome: ProcessOutcome;
}

/** Capture bounded output from a shell backend or a direct child. */
export async function captureOwned(child: OwnedProcess, maxBytes: number): Promise<CapturedProcess> {
	const stdoutDecoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	let remaining = maxBytes;
	let stdout = "";
	let stderr = "";
	let truncated = false;
	function decode(data: Buffer, decoder: StringDecoder) {
		if (data.length > remaining) truncated = true;
		const accepted = data.subarray(0, remaining);
		remaining -= accepted.length;
		return decoder.write(accepted);
	}
	child.stdout.on("data", (data: Buffer) => {
		stdout += decode(data, stdoutDecoder);
	});
	child.stderr.on("data", (data: Buffer) => {
		stderr += decode(data, stderrDecoder);
	});
	const outcome = await child.done;
	if (!truncated) {
		stdout += stdoutDecoder.end();
		stderr += stderrDecoder.end();
	}
	return { stdout, stderr, truncated, outcome };
}

export function execFileCaptured(
	command: string,
	args: readonly string[],
	options: SpawnOwnedOptions & { maxBytes: number },
	host?: ProcessHost,
): Promise<CapturedProcess> {
	if (
		!Number.isInteger(options.maxBytes) ||
		options.maxBytes < 0 ||
		options.maxBytes > bufferConstants.MAX_STRING_LENGTH
	) {
		return Promise.reject(new RangeError("Invalid capture byte limit"));
	}
	return captureOwned(spawnOwned(command, args, options, host), options.maxBytes);
}

export { powerShellArgs, runPowerShell } from "./powershell.ts";
export {
	createShellResolver,
	deferShellBackend,
	findGitBash,
	resolveShellBackend,
	type ShellBackend,
	type ShellDialect,
	type ShellDiscovery,
	type ShellResolver,
	type ShellRunner,
	type ShellRunOptions,
	type ShellSettings,
	WINDOWS_BASH_COMMAND_VAR,
} from "./shell.ts";
export { shellLiteral } from "./shell-literal.ts";
export {
	bindShutdownSignals,
	boundedAfterAbort,
	requestChildShutdown,
	type SignalSource,
	signalExitCode,
	WINDOWS_SHUTDOWN_GRACE_MS,
	watchSignals,
} from "./signals.ts";
