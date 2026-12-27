export type ProcessExit = { kind: "exited"; code: number } | { kind: "signaled"; signal: NodeJS.Signals };

export interface ProcessCleanup {
	terminationError?: Error;
	descendantsMayBeRunning?: boolean;
	/** The command ended by itself, and processes that it left running were stopped after it. */
	descendantsStopped?: boolean;
}

export type ProcessOutcome =
	| (ProcessExit & { drained: boolean } & ProcessCleanup)
	| (({ kind: "timeout" } | { kind: "aborted" }) & { drained?: false } & ProcessCleanup)
	| { kind: "spawn-error"; error: Error };

const MAX_TIMER_MS = 2_147_483_647;

export function exitStatus(code: number | null, signal: NodeJS.Signals | null): ProcessExit {
	return signal ? { kind: "signaled", signal } : { kind: "exited", code: code ?? 1 };
}

export function validDeadline(value: number | undefined): boolean {
	return value === undefined || (Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS);
}
