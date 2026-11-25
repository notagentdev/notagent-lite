export type SignalSource = Pick<NodeJS.Process, "on" | "off">;

const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

export function watchSignals(source: SignalSource, controller: AbortController, interrupt: () => void) {
	let exitCode: number | undefined;
	const handlers = Object.entries(exitCodes).map(([signal, code]) => {
		const handler = () => {
			exitCode ??= code;
			controller.abort(new Error(`Received ${signal}.`));
			interrupt();
		};
		source.on(signal, handler);
		return { signal, handler };
	});
	return {
		get exitCode() {
			return exitCode;
		},
		close() {
			for (const { signal, handler } of handlers) source.off(signal, handler);
		},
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
