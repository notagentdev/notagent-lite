import { addAbortListener } from "node:events";

// Match the agent loop's default abort grace for policies owned by the runtime.
const ABORT_GRACE_MS = 2000;

export async function awaitPolicy<T>(policy: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return policy();
	signal.throwIfAborted();
	const deadline = Promise.withResolvers<never>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const listener = addAbortListener(signal, () => {
		timer = setTimeout(() => deadline.reject(signal.reason), ABORT_GRACE_MS);
	});
	try {
		const value = await Promise.race([deadline.promise, policy()]);
		signal.throwIfAborted();
		return value;
	} catch (error) {
		signal.throwIfAborted();
		throw error;
	} finally {
		listener[Symbol.dispose]();
		clearTimeout(timer);
	}
}
