import type { Awaitable } from "./types.ts";

export function createObserver<T>(
	notify?: (value: T) => Awaitable<void>,
	reportError?: (error: unknown) => Awaitable<void>,
): (value: T) => void {
	const report = (error: unknown) => {
		try {
			const reporting = reportError?.(error);
			if (reporting) void Promise.resolve(reporting).catch(() => undefined);
		} catch {
			// Error reporting cannot recursively report its own failure.
			return;
		}
	};
	return (value) => {
		try {
			const notifying = notify?.(value);
			if (notifying) void Promise.resolve(notifying).catch(report);
		} catch (error) {
			report(error);
		}
	};
}
