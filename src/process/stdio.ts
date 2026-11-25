import { addAbortListener } from "node:events";
import type { Readable, Writable } from "node:stream";
import { exitStatus, type ProcessCleanup, type ProcessExit, type ProcessOutcome, validDeadline } from "./outcome.ts";
import { type ProcessHost, processHost, terminateTree } from "./terminate.ts";
import { resolveWindowsCommand } from "./windows-command.ts";

export interface SpawnOwnedStdioOptions {
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	/** Time to allow the leader to exit after EOF. Defaults to 500 ms. */
	graceMs?: number;
	/** Time to allow the pipes to finish after exit or termination. Defaults to 2000 ms. */
	drainMs?: number;
}

export interface StdioStop {
	kind: "exited" | "terminated" | "incomplete";
	outcome: ProcessOutcome;
	descendantsMayBeRunning?: true;
	terminationError?: Error;
}

export interface OwnedStdioProcess {
	readonly pid: number;
	readonly stdin: Writable;
	readonly stdout: Readable;
	/** Flows by default so diagnostics may be discarded when there is no reader. */
	readonly stderr: Readable;
	/** Reports leader exit after output closes or the drain deadline expires. */
	readonly done: Promise<ProcessOutcome>;
	/** Sends EOF, escalates if needed, and releases the pipes within the shutdown bounds. */
	stop(): Promise<StdioStop>;
}

function waitWithin<T>(event: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	return Promise.race([event, deadline]).finally(() => clearTimeout(timer));
}

export async function spawnOwnedStdio(
	command: string,
	args: readonly string[],
	options: SpawnOwnedStdioOptions,
	host: ProcessHost = processHost,
): Promise<OwnedStdioProcess> {
	const { cwd, env, signal, graceMs = 500, drainMs = 2000 } = options;
	signal?.throwIfAborted();
	if (!validDeadline(graceMs) || !validDeadline(drainMs)) throw new RangeError("Invalid process deadline");

	const launch =
		host.platform === "win32" ? await resolveWindowsCommand(command, args, cwd, env, host.env) : { command, args };
	signal?.throwIfAborted();
	const child = host.spawn(launch.command, launch.args, {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: host.platform !== "win32",
		windowsHide: true,
		windowsVerbatimArguments: launch.windowsVerbatimArguments,
	});
	const { pid, stdin, stdout, stderr } = child;
	const started = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<ProcessExit>();
	const closed = Promise.withResolvers<boolean>();
	const done = Promise.withResolvers<ProcessOutcome>();
	let exit: ProcessExit | undefined;
	let failure: Error | undefined;
	let drainTimer: NodeJS.Timeout | undefined;
	let stopping: Promise<StdioStop> | undefined;
	let abortListener: Disposable | undefined;

	child.once("spawn", () => started.resolve());
	child.once("error", (error) => {
		started.reject(error);
		if (pid !== undefined) streamError(error);
	});
	if (pid === undefined || !stdin || !stdout || !stderr) {
		await started.promise;
		throw new Error("Could not open child stdio pipes");
	}

	function stoppedOutcome(drained: boolean, cleanup: ProcessCleanup): ProcessOutcome {
		if (failure) return { kind: "spawn-error", error: failure };
		if (exit) return { ...exit, drained, ...cleanup };
		return { kind: "aborted", drained: false, ...cleanup };
	}

	const shutdown = async (): Promise<StdioStop> => {
		clearTimeout(drainTimer);
		abortListener?.[Symbol.dispose]();
		stdin.end();
		// A protocol reader may have detached before requesting shutdown.
		stdout.resume();
		stderr.resume();

		if (!exit) await waitWithin(exited.promise, graceMs);
		const windowsRootGone = host.platform === "win32" && exit !== undefined;
		let termination: Awaited<ReturnType<typeof terminateTree>> = "gone";
		let terminationError: Error | undefined;
		try {
			if (!windowsRootGone) termination = await terminateTree(pid, host);
		} catch (error) {
			terminationError = error instanceof Error ? error : new Error(String(error));
		}

		const drained = (await waitWithin(closed.promise, drainMs)) === true;
		const incomplete = !exit || !drained || termination === "unknown" || terminationError !== undefined;
		const cleanup = incomplete ? { descendantsMayBeRunning: true as const, terminationError } : {};
		const outcome = stoppedOutcome(drained, cleanup);
		stdin.destroy();
		stdout.destroy();
		stderr.destroy();
		child.unref();
		done.resolve(outcome);
		return {
			kind: incomplete ? "incomplete" : termination === "terminated" ? "terminated" : "exited",
			outcome,
			...cleanup,
		};
	};

	function stop(): Promise<StdioStop> {
		stopping ??= Promise.resolve().then(shutdown);
		return stopping;
	}

	function streamError(error: NodeJS.ErrnoException) {
		failure ??= error;
		void stop();
	}

	stdin.on("error", (error: NodeJS.ErrnoException) => {
		// EOF can race with the peer closing or exiting.
		if (error.code !== "EPIPE" && error.code !== "ECONNRESET" && error.code !== "ERR_STREAM_DESTROYED") {
			streamError(error);
		}
	});
	stdout.on("error", streamError);
	stderr.on("error", streamError);
	child.once("exit", (code, exitSignal) => {
		exit = exitStatus(code, exitSignal);
		exited.resolve(exit);
		if (stopping) return;
		const status = exit;
		// Keep the pipes available for a later stop to verify whether tree termination closed them.
		drainTimer = setTimeout(() => done.resolve({ ...status, drained: false, descendantsMayBeRunning: true }), drainMs);
	});
	child.once("close", () => {
		clearTimeout(drainTimer);
		const drained = stdout.readableEnded && stderr.readableEnded;
		closed.resolve(drained);
		if (!stopping) done.resolve(stoppedOutcome(drained, drained ? {} : { descendantsMayBeRunning: true }));
	});
	stderr.resume();
	await started.promise;
	if (signal) abortListener = addAbortListener(signal, () => void stop());

	return { pid, stdin, stdout, stderr, done: done.promise, stop };
}
