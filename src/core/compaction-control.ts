import type { RetryCallbacks } from "@earendil-works/pi-ai";
import {
	type CompactionResult,
	compact,
	prepareCompaction,
	SummarizationError,
	type SummaryAttempt,
	validateCompactionAnchor,
} from "../compaction/index.ts";
import { measureContext } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { isContextMessage, streamRequest } from "./request.ts";
import { errorText } from "./retry.ts";

export type CompactionReason = "manual" | "threshold" | "overflow";

export class CompactionUnavailableError extends Error {
	constructor(alreadyCompacted: boolean) {
		super(alreadyCompacted ? "Already compacted" : "Nothing to compact (session too small)");
		this.name = "CompactionUnavailableError";
	}
}

/** Spaces out automatic compactions that fail, because each attempt can cost a request over the whole context. */
export class CompactionBackoff {
	private failures = 0;
	private waiting = 0;

	/** Whether the next request goes out without another attempt. */
	skip(): boolean {
		if (this.waiting === 0) return false;
		this.waiting--;
		return true;
	}

	failed(): void {
		this.waiting = 4 * 2 ** Math.min(this.failures++, 4);
	}

	succeeded(): void {
		this.failures = this.waiting = 0;
	}
}

export function summaryCallbacks(generation: Generation, reason?: CompactionReason): RetryCallbacks {
	const { events } = generation;
	return {
		onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) =>
			events.emit({ type: "summarization_retry_scheduled", attempt, maxAttempts, delayMs, errorMessage }),
		onRetryAttemptStart: () =>
			events.emit(
				reason
					? { type: "summarization_retry_attempt_start", source: "compaction", reason }
					: { type: "summarization_retry_attempt_start", source: "branchSummary" },
			),
		onRetryFinished: () => events.emit({ type: "summarization_retry_finished" }),
	};
}

export async function recordAttempts(generation: Generation, kind: string, attempts: readonly SummaryAttempt[]) {
	for (const { model, provider, usage } of attempts) {
		const entry = await generation.session.appendUsage(kind, provider, model, usage);
		generation.announceEntry(entry.id);
	}
}

export async function runCompaction(
	generation: Generation,
	model: NonNullable<Generation["model"]>,
	reason: CompactionReason,
	parentSignal: AbortSignal,
	customInstructions?: string,
	controller = new AbortController(),
): Promise<CompactionResult | undefined> {
	const phase = generation.machine.phase;
	if (phase !== "preflight" && phase !== "running") throw new Error(`Unexpected compaction entry phase ${phase}`);
	await generation.prepareModelRequests(parentSignal);
	const settings = generation.settings.getCompactionSettings(model);
	const session = generation.session;
	await generation.writes.flush();
	parentSignal.throwIfAborted();
	const branch = session.getBranch();
	const current = generation.project();
	const projection = {
		...current,
		messages: current.messages.filter(isContextMessage),
		entries: current.entries.map(({ sourceEntry, messages }) => ({
			sourceEntry,
			messages: messages.filter(isContextMessage),
		})),
	};
	// The size the user sees in the footer: provider usage, system prompt and tools included.
	const tokensBefore = measureContext(generation, model);
	const planned = prepareCompaction(branch, settings, {
		projection,
		foldedRanges: generation.foldReplacements(),
		tokensBefore,
	});
	if (!planned) {
		if (reason === "manual") throw new CompactionUnavailableError(branch.at(-1)?.type === "compaction");
		return undefined;
	}
	const preparation = { ...planned, systemMessage: generation.checkpointSystem() };
	const signal = AbortSignal.any([parentSignal, controller.signal]);
	generation.compaction = controller;
	generation.machine.move("compacting");
	generation.events.emit({ type: "compaction_start", reason });
	const willRetry = reason === "overflow";
	let result: CompactionResult | undefined;
	let fromExtension = false;
	let aborted = false;
	let errorMessage: string | undefined;
	try {
		const override = await awaitPolicy(
			() =>
				generation.extensions.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: branch,
					reason,
					customInstructions,
					willRetry,
					signal,
				}),
			signal,
		);
		signal.throwIfAborted();
		if (override?.cancel) {
			aborted = true;
			return undefined;
		}
		await generation.hook({ event: "PreCompact", reason, custom_instructions: customInstructions }, signal);
		signal.throwIfAborted();
		const verdict = await generation.claude.preCompact(reason, customInstructions, signal);
		signal.throwIfAborted();
		if (verdict.blocked) {
			aborted = true;
			return undefined;
		}
		fromExtension = override?.compaction !== undefined;
		const summarized = {
			...(override?.compaction ??
				(await summarize(generation, model, preparation, reason, signal, verdict.instructions))),
			tokensBefore: override?.compaction?.tokensBefore ?? tokensBefore,
		};
		const extensionUsage = override?.compaction?.usage;
		if (extensionUsage)
			await generation.writes.run(() =>
				recordAttempts(generation, "compaction", [
					{
						provider: model.provider,
						model: model.id,
						usage: extensionUsage,
					},
				]),
			);
		const compactionEntry = await generation.writes.run(async () => {
			signal.throwIfAborted();
			const currentBranch = session.getBranch();
			validateCompactionAnchor(currentBranch, summarized.firstKeptEntryId);
			const id = await session.appendCompaction(
				summarized.summary,
				summarized.firstKeptEntryId,
				summarized.tokensBefore,
				summarized.details,
				fromExtension,
				undefined,
				generation.systemSnapshot(),
			);
			const entry = session.getEntry(id);
			if (entry?.type !== "compaction") throw new Error("Missing committed checkpoint");
			return entry;
		});
		result = summarized;
		generation.compactionBackoff.succeeded();
		generation.notifyExtension({ type: "session_compact", compactionEntry, fromExtension, reason, willRetry });
		generation.observeHook({ event: "PostCompact", reason }, signal);
		await generation.claude.compacted(reason, summarized.summary, signal);
		return result;
	} catch (error) {
		aborted = signal.aborted || (error instanceof SummarizationError && error.aborted);
		if (!aborted) {
			errorMessage = errorText(error);
			// Do not defer future work for local validation failures, hook vetoes or manual attempts.
			if (reason !== "manual" && error instanceof SummarizationError && error.attempts.length)
				generation.compactionBackoff.failed();
		}
		generation.notifyExtension({
			type: "session_compact_failed",
			reason,
			fromExtension,
			willRetry,
			aborted,
			errorMessage,
		});
		if (!aborted) throw error;
		return undefined;
	} finally {
		generation.compaction = undefined;
		generation.machine.move(phase);
		generation.events.emit({
			type: "compaction_end",
			reason,
			result,
			aborted,
			errorMessage,
			willRetry: willRetry && !!result && !signal.aborted,
		});
	}
}

async function summarize(
	generation: Generation,
	model: NonNullable<Generation["model"]>,
	preparation: NonNullable<ReturnType<typeof prepareCompaction>>,
	reason: CompactionReason,
	signal: AbortSignal,
	instructions?: string,
) {
	let attempts: readonly SummaryAttempt[] = [];
	try {
		const result = await compact(
			preparation,
			model,
			undefined,
			undefined,
			instructions,
			signal,
			generation.thinking,
			(m, context, options) =>
				streamRequest(generation, m, context, { ...options, ...generation.summaryStreamOptions(m) }),
			undefined,
			generation.settings.getRetrySettings(),
			summaryCallbacks(generation, reason),
			generation.session.getSessionId(),
		);
		attempts = result.attempts;
		return result;
	} catch (error) {
		if (error instanceof SummarizationError) attempts = error.attempts;
		throw error;
	} finally {
		await generation.writes.run(() => recordAttempts(generation, "compaction", attempts));
	}
}
