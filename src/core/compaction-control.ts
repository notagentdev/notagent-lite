import { addAbortListener } from "node:events";
import type { RetryCallbacks } from "@earendil-works/pi-ai";
import {
	type CompactionResult,
	compact,
	prepareCompaction,
	SummarizationError,
	type SummaryAttempt,
	validateCompactionAnchor,
} from "../compaction/index.ts";
import { replacements } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { isContextMessage, streamRequest } from "./request.ts";
import { errorText } from "./retry.ts";

export type CompactionReason = "manual" | "threshold" | "overflow";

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
	signal: AbortSignal,
	customInstructions?: string,
): Promise<CompactionResult | undefined> {
	const phase = generation.machine.phase;
	if (phase !== "preflight" && phase !== "running") throw new Error(`Unexpected compaction entry phase ${phase}`);
	const settings = generation.settings.getCompactionSettings(model);
	const session = generation.session;
	await generation.writes.flush();
	signal.throwIfAborted();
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
	const preparation = prepareCompaction(branch, settings, { projection, foldedRanges: replacements(generation) });
	if (!preparation) return undefined;
	generation.machine.move("compacting");
	generation.events.emit({ type: "compaction_start", reason });
	const willRetry = reason === "overflow";
	let result: CompactionResult | undefined;
	let fromExtension = false;
	let aborted = false;
	let errorMessage: string | undefined;
	try {
		const override = await compactPolicy(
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
		fromExtension = override?.compaction !== undefined;
		const summarized =
			override?.compaction ?? (await summarize(generation, model, preparation, reason, signal, customInstructions));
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
			);
			const entry = session.getEntry(id);
			if (entry?.type !== "compaction") throw new Error("Missing committed checkpoint");
			return entry;
		});
		result = summarized;
		generation.notifyExtension({ type: "session_compact", compactionEntry, fromExtension, reason, willRetry });
		generation.observeHook({ event: "PostCompact", reason }, signal);
		return result;
	} catch (error) {
		aborted = signal.aborted || (error instanceof SummarizationError && error.aborted);
		if (!aborted) errorMessage = errorText(error);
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

// Extensions can finish policy work after cancellation. Its answer cannot reach the writer then.
async function compactPolicy<T>(policy: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	const cancelled = Promise.withResolvers<undefined>();
	const listener = addAbortListener(signal, () => cancelled.resolve(undefined));
	try {
		return await Promise.race([policy, cancelled.promise]);
	} finally {
		listener[Symbol.dispose]();
	}
}
