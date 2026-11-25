// Shared across calls and sessions, including workers still exiting.
const DEFAULT_MAX_CODEMODE_WORKERS = 2;

/** Prefer the notagent-lite variable and accept the pi name for existing setups. */
export function maxCodemodeWorkers(): number {
	for (const raw of [process.env.NOTAGENT_LITE_CODEMODE_MAX_WORKERS, process.env.PI_CODEMODE_MAX_WORKERS]) {
		const value = Number(raw);
		if (Number.isSafeInteger(value) && value > 0) return value;
	}
	return DEFAULT_MAX_CODEMODE_WORKERS;
}
/**
 * How long a script waits for a free worker before failing. Bounds the wait when every worker is
 * held by a script that waits on another script, for example an in-process subagent that uses codemode.
 */
export const CODEMODE_WORKER_WAIT_MS = 60_000;
type Admission = "reserved" | "aborted" | "timeout";

// Keep the pool process-wide so a settling generation cannot start overlapping replacement workers.
function createWorkerPool() {
	let active = 0;
	const waiters = new Set<() => void>();

	const admit = () => {
		const limit = maxCodemodeWorkers();
		for (const grant of waiters) {
			if (active >= limit) return;
			active++;
			grant();
		}
	};

	return {
		reserveCodemodeWorker(signal: AbortSignal | undefined, timeoutMs: number): Promise<Admission> {
			if (signal?.aborted) return Promise.resolve("aborted");
			if (timeoutMs <= 0) return Promise.resolve("timeout");
			return new Promise((resolve) => {
				const settle = (outcome: Admission) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					waiters.delete(grant);
					resolve(outcome);
				};
				const grant = () => settle("reserved");
				const onAbort = () => settle("aborted");
				const timer = setTimeout(() => settle("timeout"), timeoutMs);
				waiters.add(grant);
				signal?.addEventListener("abort", onAbort, { once: true });
				admit();
			});
		},

		releaseCodemodeWorker(): void {
			active--;
			admit();
		},
	};
}

export const { reserveCodemodeWorker, releaseCodemodeWorker } = createWorkerPool();
