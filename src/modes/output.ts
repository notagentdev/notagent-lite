import { Console } from "node:console";
import type { Writable } from "node:stream";

export interface OutputWriter {
	write(frame: string): Promise<void>;
	drain(signal?: AbortSignal): Promise<void>;
	availableBytes?(): number;
	readonly maxPendingBytes?: number;
}

export interface OutputChannel extends OutputWriter {
	close(signal?: AbortSignal): Promise<void>;
}

interface OutputOptions {
	/** Total bytes admitted concurrently, including the frame currently being flushed. */
	maxPendingBytes?: number;
	onError?: (error: Error) => void;
}

function writeFailure(destination: string, error: Error): Error {
	const code = "code" in error && typeof error.code === "string" ? error.code : "";
	const message = error.message.trim();
	// Node builds some system errors without a usable text; the code then names the cause.
	const detail = message.includes(code) ? message : message ? `${message} (${code})` : code;
	return new Error(`Could not write ${destination}: ${detail}`, { cause: error });
}

/** A single ordered writer for complete stdout frames. Acquiring it reserves stdout until close. */
export function createOutputChannel(
	stdout: Writable = process.stdout,
	stderr: Writable = process.stderr,
	{ maxPendingBytes = 16 * 1024 * 1024, onError }: OutputOptions = {},
): OutputChannel {
	if (stdout === stderr) throw new Error("Stdout and stderr must be separate streams.");
	const originalConsole = globalThis.console;
	const writeStdout = stdout.write.bind(stdout);
	const writeStderr = stderr.write.bind(stderr);
	const originals = new Map<Writable, Writable["write"]>();
	const failure = new AbortController();
	let pendingBytes = 0;
	let tail = Promise.resolve();
	let closing: Promise<void> | undefined;
	let rejectActive: ((error: Error) => void) | undefined;

	const fail = (error: Error) => {
		if (failure.signal.aborted) return;
		rejectActive?.(error);
		failure.abort(error);
		onError?.(error);
	};
	const stderrFailure = (error: Error) => fail(writeFailure("stderr", error));
	const stdoutFailure = (error: Error) => fail(writeFailure("stdout", error));

	for (const stream of new Set<Writable>([process.stdout, process.stderr, stdout])) {
		if (stream === stderr) continue;
		originals.set(stream, stream.write);
		stream.write = writeStderr;
	}
	globalThis.console = new Console({ stdout: stderr, stderr });
	stdout.on("error", stdoutFailure);
	stderr.on("error", stderrFailure);

	async function write(frame: string): Promise<void> {
		if (closing) throw new Error("Output channel is closed.");
		failure.signal.throwIfAborted();
		if (!frame) return;
		const bytes = Buffer.byteLength(frame);
		if (bytes > maxPendingBytes - pendingBytes) {
			const error = new Error(`Stdout exceeded its ${maxPendingBytes}-byte pending output limit.`);
			fail(error);
			throw error;
		}
		pendingBytes += bytes;
		const flushed = tail.then(() => {
			failure.signal.throwIfAborted();
			return new Promise<void>((resolve, reject) => {
				rejectActive = reject;
				writeStdout(frame, (error) => {
					if (error) stdoutFailure(error);
					else resolve();
				});
			});
		});
		tail = flushed.then(
			() => {
				pendingBytes -= bytes;
				rejectActive = undefined;
			},
			(error: Error) => {
				pendingBytes -= bytes;
				rejectActive = undefined;
				fail(error);
			},
		);
		await flushed;
	}

	async function drain(shutdown?: AbortSignal): Promise<void> {
		const signal = shutdown ? AbortSignal.any([failure.signal, shutdown]) : failure.signal;
		const cancelled = Promise.withResolvers<never>();
		const onAbort = () => cancelled.reject(signal.reason);
		const drained = async () => {
			let current: Promise<void>;
			do {
				current = tail;
				await current;
				signal.throwIfAborted();
			} while (current !== tail);
			await new Promise<void>((resolve, reject) => {
				if (stderr.destroyed || stderr.writableEnded) return resolve();
				writeStderr("", (error) => {
					if (error) reject(writeFailure("stderr", error));
					else resolve();
				});
			});
		};
		try {
			// A full pipe can stay full indefinitely. Only the caller that owns shutdown can set a deadline.
			signal.throwIfAborted();
			signal.addEventListener("abort", onAbort, { once: true });
			await Promise.race([drained(), cancelled.promise]);
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
			throw error;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	function close(signal?: AbortSignal): Promise<void> {
		closing ??= drain(signal).finally(() => {
			globalThis.console = originalConsole;
			for (const [stream, original] of originals) stream.write = original;
			stdout.off("error", stdoutFailure);
			stderr.off("error", stderrFailure);
		});
		return closing;
	}

	return { write, drain, close, maxPendingBytes, availableBytes: () => maxPendingBytes - pendingBytes };
}
