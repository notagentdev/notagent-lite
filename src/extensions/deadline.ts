import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";

const extensionDeadline = new AsyncLocalStorage<AbortSignal>();

export function withinExtensionDeadline<T>(deadline: AbortSignal, run: () => T): T {
	return extensionDeadline.run(deadline, run);
}

export async function waitForExtensionHandler<T>(handler: () => Promise<T>): Promise<T> {
	const deadline = extensionDeadline.getStore();
	if (!deadline) return handler();
	deadline.throwIfAborted();
	const expired = Promise.withResolvers<never>();
	const listener = addAbortListener(deadline, () => expired.reject(deadline.reason));
	try {
		const value = await Promise.race([handler(), expired.promise]);
		deadline.throwIfAborted();
		return value;
	} finally {
		listener[Symbol.dispose]();
	}
}

export function extensionDeadlineExpired(): boolean {
	return extensionDeadline.getStore()?.aborted ?? false;
}
