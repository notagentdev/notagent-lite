import type { ChildProcess } from "node:child_process";

export interface SignalSource {
	on(event: string, listener: (value?: unknown) => void): unknown;
	off(event: string, listener: (value?: unknown) => void): unknown;
}

const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 149 } as const;
type ShutdownSignal = keyof typeof exitCodes;
// Allow the bounded taskkill attempt and session disposal before forcing exit.
export const WINDOWS_SHUTDOWN_GRACE_MS = 10_000;

const shutdownMessage = "notagent-lite:shutdown";

function isShutdownSignal(signal: unknown): signal is ShutdownSignal {
	return typeof signal === "string" && Object.hasOwn(exitCodes, signal);
}

export function signalExitCode(signal: string): number | undefined {
	return isShutdownSignal(signal) ? exitCodes[signal] : undefined;
}

export function bindShutdownSignals(
	source: SignalSource,
	onSignal: (signal: ShutdownSignal, code: number) => void,
	platform = process.platform,
	watchDisconnect = false,
	onIpcSignal = onSignal,
): () => void {
	const names: readonly ShutdownSignal[] =
		platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
	const handlers = names.map((signal) => {
		const handler = () => onSignal(signal, exitCodes[signal]);
		source.on(signal, handler);
		return { signal, handler };
	});
	const onMessage = (message: unknown) => {
		if (typeof message !== "object" || message === null || !("type" in message) || message.type !== shutdownMessage)
			return;
		if ("signal" in message && isShutdownSignal(message.signal)) onIpcSignal(message.signal, exitCodes[message.signal]);
	};
	const onDisconnect = () => onIpcSignal("SIGTERM", exitCodes.SIGTERM);
	if (platform === "win32") source.on("message", onMessage);
	if (watchDisconnect) source.on("disconnect", onDisconnect);
	return () => {
		for (const { signal, handler } of handlers) source.off(signal, handler);
		if (platform === "win32") source.off("message", onMessage);
		if (watchDisconnect) source.off("disconnect", onDisconnect);
	};
}

export function requestChildShutdown(
	child: Pick<ChildProcess, "connected" | "send" | "kill"> & {
		stdin?: Pick<NonNullable<ChildProcess["stdin"]>, "end"> | null;
	},
	signal: ShutdownSignal,
	platform = process.platform,
): void {
	if (platform !== "win32") {
		child.kill(signal);
		return;
	}
	// Windows child.kill() terminates the child immediately. Console close can only
	// be handled briefly before Windows terminates the process. Forced OS
	// termination never reaches JavaScript. For console events
	// and client shutdown, give the child's protocol time to drain via IPC or EOF.
	if (child.connected)
		child.send({ type: shutdownMessage, signal }, (error) => {
			if (error) child.stdin?.end();
		});
	else child.stdin?.end();
}

export function watchSignals(
	source: SignalSource,
	controller: AbortController,
	interrupt: () => void,
	platform = process.platform,
	ipcOnly = false,
) {
	let exitCode: number | undefined;
	const close = bindShutdownSignals(
		source,
		(signal, code) => {
			if (exitCode !== undefined) return;
			exitCode = code;
			controller.abort(new Error(`Received ${signal}.`));
			interrupt();
		},
		platform,
		ipcOnly,
	);
	return {
		get exitCode() {
			return exitCode;
		},
		close,
	};
}

export async function boundedAfterAbort<T>(work: Promise<T>, signal: AbortSignal, timeoutMs = 2_000): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => {
		timer = setTimeout(
			() => timeout.reject(new Error(`Timed out cancelling the session after ${timeoutMs} ms.`)),
			timeoutMs,
		);
	};
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([work, timeout.promise]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}
