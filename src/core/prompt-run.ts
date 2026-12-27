import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import { type RunOutcome, runLoop } from "../agent/index.ts";
import { applyBoundary } from "./boundary.ts";
import { runCompaction } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions } from "./create.ts";
import type { Generation } from "./generation.ts";
import { RunRetry } from "./retry.ts";
import { SessionRunHost } from "./run-host.ts";

export async function runPromptLoop(
	generation: Generation,
	options: CreateSessionRuntimeOptions,
	initial: AgentMessage[],
	signal: AbortSignal,
	queueOnly: boolean,
): Promise<RunOutcome> {
	const retry = new RunRetry();
	const host = new SessionRunHost(generation, options, initial, () =>
		retry.finish({ status: "completed", messages: [] }, generation.events),
	);
	let failed: AssistantMessage | undefined;
	let overflowTried = false;
	/** How often Stop hooks continued the turn without a tool call in between. */
	let stopContinuations = 0;
	let admission: Parameters<SessionRunHost["admitStartup"]>[1] = queueOnly ? "queue" : "initial";
	let outcome: RunOutcome = { status: "aborted", messages: [] };
	while (!signal.aborted) {
		host.beginAttempt(failed);
		generation.notify({ type: "agent_start" });
		let emptyDrain = false;
		try {
			emptyDrain = !(await host.admitStartup(signal, admission));
			outcome = emptyDrain ? { status: "completed", messages: [] } : await runLoop(host, signal);
		} catch (error) {
			outcome = signal.aborted ? { status: "aborted", messages: [] } : { status: "failed", error, messages: [] };
		}
		admission = "initial";
		await host.joinMaintenance();
		await generation.writes.flush();
		outcome.messages = host.completeAttempt(outcome.messages);
		const model = host.lastModel;
		const overflow = outcome.status === "error" && model && isContextOverflow(outcome.message, model.contextWindow);
		// Only an overflow right after a compaction shows that compacting does not help.
		if (outcome.messages.some((message) => message.role === "assistant" && message.stopReason !== "error"))
			overflowTried = false;
		const canCompact = overflow && !overflowTried && generation.settings.getCompactionEnabled() && !signal.aborted;
		const policy = generation.settings.getRetrySettings();
		const canRetry = !overflow && !signal.aborted && retry.canRetry(outcome, policy);
		const messages = outcome.messages;
		generation.events.emit({ type: "agent_end", messages, willRetry: !!canCompact || canRetry });
		generation.notifyExtension({ type: "agent_end", messages });
		if (signal.aborted) break;
		if (canCompact && model && outcome.status === "error") {
			overflowTried = true;
			const result = await runCompaction(generation, model, "overflow", signal);
			if (signal.aborted) break;
			if (result) {
				failed = outcome.message;
				continue;
			}
		}
		if (canRetry && outcome.status === "error") {
			failed = outcome.message;
			if (
				await retry.wait(
					failed.errorMessage ?? "Provider request failed",
					policy,
					generation.machine,
					generation.events,
					signal,
				)
			)
				continue;
			break;
		}
		retry.finish(outcome, generation.events);
		await host.flushDeferred();
		if (emptyDrain) return outcome;
		const boundary = outcome.status === "failed" ? "error" : outcome.status;
		if (host.receivedToolResults) stopContinuations = 0;
		// A turn that a hook ended runs no Stop hooks. Queued prompts continue the turn on their own.
		const hooksContinue: boolean =
			outcome.status === "completed" &&
			!host.endedByHook &&
			!generation.queue.pendingCount &&
			(await generation.claude.stop(outcome.messages, stopContinuations, signal));
		if (hooksContinue) stopContinuations++;
		const resumed = await applyBoundary(generation, { type: "agent_before_settle", outcome: boundary }, signal);
		if (!resumed && !hooksContinue && (outcome.status !== "completed" || !generation.queue.pendingCount))
			return outcome;
		failed = undefined;
		admission = resumed || hooksContinue ? "continue" : "queue";
	}
	if (signal.aborted) outcome = { status: "aborted", messages: outcome.messages };
	retry.finish(outcome, generation.events);
	await host.flushDeferred();
	return outcome;
}
