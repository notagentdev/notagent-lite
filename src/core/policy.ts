import { addAbortListener } from "node:events";
import { withinExtensionDeadline } from "../extensions/index.ts";

// Match the agent loop's default abort grace for policies owned by the runtime.
const ABORT_GRACE_MS = 2000;

export class ExtensionPolicyTimeout extends Error {
	constructor() {
		super("Extension handler exceeded the abort grace period");
	}
}

export async function awaitPolicy<T>(
	policy: () => Promise<T>,
	signal?: AbortSignal,
	{ finishAfterAbort = false, onTimeout }: { finishAfterAbort?: boolean; onTimeout?: (fault: Error) => void } = {},
): Promise<T> {
	if (!signal) return policy();
	if (!finishAfterAbort) signal.throwIfAborted();
	const deadline = new AbortController();
	const expired = Promise.withResolvers<never>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const startGrace = () => {
		timer = setTimeout(() => {
			const fault = new ExtensionPolicyTimeout();
			deadline.abort(fault);
			onTimeout?.(fault);
			expired.reject(fault);
		}, ABORT_GRACE_MS);
	};
	const listener = signal.aborted ? undefined : addAbortListener(signal, startGrace);
	if (signal.aborted) startGrace();
	try {
		const value = await Promise.race([withinExtensionDeadline(deadline.signal, policy), expired.promise]);
		if (!finishAfterAbort) signal.throwIfAborted();
		return value;
	} catch (error) {
		if (!finishAfterAbort) signal.throwIfAborted();
		throw error;
	} finally {
		listener?.[Symbol.dispose]();
		clearTimeout(timer);
	}
}
