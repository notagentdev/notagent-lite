import { Console } from "node:console";
import type { Writable } from "node:stream";

export interface OutputWriter {
	write(frame: string): Promise<void>;
	drain(): Promise<void>;
	availableBytes?(): number;
	readonly maxPendingBytes?: number;
}

export interface OutputChannel extends OutputWriter {
	close(): Promise<void>;
}

interface OutputOptions {
	/** Total bytes admitted concurrently, including the frame currently being flushed. */
	maxPendingBytes?: number;
	drainTimeoutMs?: number;
	onError?: (error: Error) => void;
}

/** A single ordered writer for complete stdout frames. Acquiring it reserves stdout until close. */
export function createOutputChannel(
	stdout: Writable = process.stdout,
	stderr: Writable = process.stderr,
	{ maxPendingBytes = 16 * 1024 * 1024, drainTimeoutMs = 2_000, onError }: OutputOptions = {},
): OutputChannel {
	if (stdout === stderr) throw new Error("Stdout and stderr must be separate streams.");
	const originalConsole = globalThis.console;
	const writeStdout = stdout.write.bind(stdout);
	const writeStderr = stderr.write.bind(stderr);
	const originals = new Map<Writable, Writable["write"]>();
	let failure: Error | undefined;
	let pendingBytes = 0;
	let tail = Promise.resolve();
	let closing: Promise<void> | undefined;
	let rejectActive: ((error: Error) => void) | undefined;

	const fail = (error: Error) => {
		if (failure) return;
		failure = error;
		rejectActive?.(error);
		onError?.(error);
	};
	const stderrFailure = (error: Error) => fail(new Error(`Could not write stderr: ${error.message}`, { cause: error }));
	const stdoutFailure = (error: Error) => fail(new Error(`Could not write stdout: ${error.message}`, { cause: error }));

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
		if (failure) throw failure;
		if (!frame) return;
		const bytes = Buffer.byteLength(frame);
		if (bytes > maxPendingBytes - pendingBytes) {
			const error = new Error(`Stdout exceeded its ${maxPendingBytes}-byte pending output limit.`);
			fail(error);
			throw error;
		}
		pendingBytes += bytes;
		const flushed = tail.then(() => {
			if (failure) throw failure;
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

	async function drain(): Promise<void> {
		if (failure) throw failure;
		let timer: NodeJS.Timeout | undefined;
		const drained = async () => {
			let current: Promise<void>;
			do {
				current = tail;
				await current;
				if (failure) throw failure;
			} while (current !== tail);
			await new Promise<void>((resolve, reject) => {
				if (stderr.destroyed || stderr.writableEnded) return resolve();
				writeStderr("", (error) => {
					if (error) reject(error);
					else resolve();
				});
			});
		};
		try {
			await Promise.race([
				drained(),
				new Promise<never>((resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`Timed out draining output after ${drainTimeoutMs} ms.`)),
						drainTimeoutMs,
					);
				}),
			]);
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	function close(): Promise<void> {
		closing ??= drain().finally(() => {
			globalThis.console = originalConsole;
			for (const [stream, original] of originals) stream.write = original;
			stdout.off("error", stdoutFailure);
			stderr.off("error", stderrFailure);
		});
		return closing;
	}

	return { write, drain, close, maxPendingBytes, availableBytes: () => maxPendingBytes - pendingBytes };
}
