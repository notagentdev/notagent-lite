import { setTimeout } from "node:timers/promises";
import { isRetryableAssistantError, type RetryPolicy, retryDelayMs } from "@earendil-works/pi-ai";
import type { RunOutcome } from "../agent/index.ts";
import type { SessionEvents } from "./events.ts";
import type { RuntimeState } from "./state.ts";

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class RunRetry {
	attempt = 0;

	canRetry(outcome: RunOutcome, policy: RetryPolicy): outcome is Extract<RunOutcome, { status: "error" }> {
		return (
			policy.enabled &&
			this.attempt < policy.maxRetries &&
			outcome.status === "error" &&
			isRetryableAssistantError(outcome.message)
		);
	}

	async wait(message: string, policy: RetryPolicy, state: RuntimeState, events: SessionEvents, signal: AbortSignal) {
		state.move("retry-wait");
		const attempt = ++this.attempt;
		const delayMs = retryDelayMs(policy, attempt);
		events.emit({ type: "auto_retry_start", attempt, maxAttempts: policy.maxRetries, delayMs, errorMessage: message });
		try {
			await setTimeout(delayMs, undefined, { signal });
		} catch (error) {
			if (!signal.aborted) throw error;
			return false;
		}
		state.move("running");
		return true;
	}

	finish(outcome: RunOutcome, events: SessionEvents): void {
		if (!this.attempt) return;
		const attempt = this.attempt;
		this.attempt = 0;
		const finalError =
			outcome.status === "aborted"
				? "Retry cancelled"
				: outcome.status === "failed"
					? errorText(outcome.error)
					: outcome.status === "error"
						? (outcome.message.errorMessage ?? "Provider request failed")
						: undefined;
		events.emit({ type: "auto_retry_end", success: outcome.status === "completed", attempt, finalError });
	}
}
