import type { Awaitable, RunHost } from "./types.ts";

export interface AbortGrace {
	readonly expired: AbortSignal;
	wait<T>(operation: () => Awaitable<T>): Promise<T | undefined>;
	dispose(): void;
}

function scheduleTimer(callback: () => void, delayMs: number): () => void {
	const timer = setTimeout(callback, delayMs);
	return () => clearTimeout(timer);
}

export function createAbortGrace(host: RunHost, signal: AbortSignal): AbortGrace {
	const deadline = new AbortController();
	let cancelTimer: (() => void) | undefined;
	const onAbort = () => {
		const expire = () => deadline.abort();
		const delay = host.abortGraceMs ?? 2000;
		cancelTimer = host.scheduleTimer ? host.scheduleTimer(expire, delay) : scheduleTimer(expire, delay);
	};
	signal.addEventListener("abort", onAbort, { once: true });

	return {
		expired: deadline.signal,
		async wait<T>(operation: () => Awaitable<T>) {
			if (deadline.signal.aborted) return undefined;
			const timeout = Promise.withResolvers<undefined>();
			const expire = () => timeout.resolve(undefined);
			deadline.signal.addEventListener("abort", expire, { once: true });
			try {
				return await Promise.race([timeout.promise, operation()]);
			} catch (error) {
				if (signal.aborted) return undefined;
				throw error;
			} finally {
				deadline.signal.removeEventListener("abort", expire);
			}
		},
		dispose() {
			signal.removeEventListener("abort", onAbort);
			cancelTimer?.();
		},
	};
}
