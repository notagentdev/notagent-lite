import { spawnSync } from "node:child_process";
import { addAbortListener } from "node:events";
import { win32 } from "node:path";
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

interface TreeSweep {
	termination: Awaited<ReturnType<typeof terminateTree>>;
	terminationError?: Error;
}

/**
 * Leaders of running servers, killed with their trees when the process exits without stopping them,
 * for example after an uncaught error: process group ids on POSIX, the leaders' pids on Windows.
 * Without it, a server that ignores EOF (or a wrapper such as `cmd /c x.bat` and what it started)
 * keeps running after the host is gone.
 */
const liveLeaders = new Map<number, { host: ProcessHost; launch: object }>();
let exitHookInstalled = false;

function killLiveLeaders(): void {
	const windows: number[] = [];
	for (const [pid, { host }] of liveLeaders) {
		if (host.platform === "win32") windows.push(pid);
		else {
			try {
				(host.kill ?? process.kill)(-pid, "SIGTERM");
			} catch {}
		}
	}
	liveLeaders.clear();
	if (!windows.length) return;
	// The exit handler must be synchronous. windowsHide keeps a console close from ending taskkill too.
	const systemRoot = Object.entries(process.env).find(([key]) => key.toLowerCase() === "systemroot")?.[1];
	const taskkill = win32.join(systemRoot || "C:\\Windows", "System32", "taskkill.exe");
	const pidArgs = windows.flatMap((pid) => ["/PID", String(pid)]);
	spawnSync(taskkill, ["/F", "/T", ...pidArgs], { stdio: "ignore", timeout: 2000, windowsHide: true });
}

function trackLeader(pid: number, host: ProcessHost): () => void {
	if (!exitHookInstalled) {
		exitHookInstalled = true;
		process.once("exit", killLiveLeaders);
	}
	// Released up to three times (exit, close, stop); only this launch's entry, since the system may give its pid to
	// another server once it exited.
	const launch = {};
	liveLeaders.set(pid, { host, launch });
	return () => {
		if (liveLeaders.get(pid)?.launch === launch) liveLeaders.delete(pid);
	};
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
	let pipesClosed = false;
	let sweep: Promise<TreeSweep> | undefined;

	child.once("spawn", () => started.resolve());
	// On POSIX the group can outlive its leader while descendants hold the pipes, so it stays tracked
	// until the pipes close or the sweep ran. On Windows taskkill /T reaches nothing through an exited
	// pid, which Windows may give to another process, so it is released at exit.
	const release = pid === undefined ? () => false : trackLeader(pid, host);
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

	function releaseAbortListener(): void {
		abortListener?.[Symbol.dispose]();
		abortListener = undefined;
	}

	async function terminateOwnedTree(childPid: number): Promise<TreeSweep> {
		try {
			if (host.platform === "win32" && exit) return { termination: "gone" };
			return { termination: await terminateTree(childPid, host) };
		} catch (error) {
			return { termination: "unknown", terminationError: error instanceof Error ? error : new Error(String(error)) };
		}
	}

	async function finishClose(drained: boolean): Promise<void> {
		const tree = await sweep;
		const incomplete = !drained || tree?.termination === "unknown";
		const cleanup = incomplete
			? { descendantsMayBeRunning: true as const, terminationError: tree?.terminationError }
			: {};
		done.resolve(stoppedOutcome(drained, cleanup));
	}

	const shutdown = async (): Promise<StdioStop> => {
		clearTimeout(drainTimer);
		releaseAbortListener();
		stdin.end();
		// A protocol reader may have detached before requesting shutdown.
		stdout.resume();
		stderr.resume();

		if (!exit) await waitWithin(exited.promise, graceMs);
		sweep ??= terminateOwnedTree(pid);
		const { termination, terminationError } = await sweep;
		release();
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
		if (
			error.code !== "EPIPE" &&
			error.code !== "ECONNRESET" &&
			error.code !== "ERR_STREAM_DESTROYED" &&
			!(host.platform === "win32" && error.code === "EOF")
		) {
			streamError(error);
		}
	});
	stdout.on("error", streamError);
	stderr.on("error", streamError);
	child.once("exit", (code, exitSignal) => {
		exit = exitStatus(code, exitSignal);
		if (host.platform === "win32") release();
		exited.resolve(exit);
		// A descendant may outlive the leader with all three pipes redirected. Sweep
		// while the process group still belongs to this launch and reuse that result.
		if (host.platform !== "win32") {
			sweep ??= terminateOwnedTree(pid);
			// The swept group is gone; a descendant that left it can keep the pipes open, so close may never come.
			void sweep.then(release);
		}
		if (stopping) return;
		const status = exit;
		drainTimer = setTimeout(() => done.resolve({ ...status, drained: false, descendantsMayBeRunning: true }), drainMs);
	});
	child.once("close", () => {
		clearTimeout(drainTimer);
		release();
		pipesClosed = true;
		releaseAbortListener();
		const drained = stdout.readableEnded && stderr.readableEnded;
		closed.resolve(drained);
		if (!stopping) void finishClose(drained);
	});
	stderr.resume();
	await started.promise;
	if (signal && !pipesClosed && !stopping) abortListener = addAbortListener(signal, () => void stop());

	return { pid, stdin, stdout, stderr, done: done.promise, stop };
}
