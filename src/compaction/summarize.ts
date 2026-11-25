import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	contentText,
	type Model,
	normalizeContext,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	type SimpleStreamOptions,
	type Usage,
	uuidv7,
} from "@earendil-works/pi-ai";
import { fileDetails, formatFiles, serializeHistory } from "./evidence.ts";
import { type CompactionCheckpoint, estimateRequestTokens } from "./planning.ts";
import {
	SUMMARIZATION_PROMPT,
	SUMMARIZATION_SYSTEM_PROMPT,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./prompts.ts";
import type { CompactionPreparation, CompactionResult, SummaryCancellationOptions } from "./types.ts";

export interface SummaryAttempt {
	provider: string;
	model: string;
	usage: Usage;
}

/** Successful results expose the final response's usage and every provider attempt separately. */
export interface SummaryAttempts {
	attempts: readonly SummaryAttempt[];
}

export class SummarizationError extends Error implements SummaryAttempts {
	readonly aborted: boolean;
	readonly attempts: readonly SummaryAttempt[];
	readonly usage?: Usage;

	constructor(message: string, aborted: boolean, attempts: readonly SummaryAttempt[], cause?: unknown) {
		super(message, { cause });
		this.name = aborted ? "AbortError" : "SummarizationError";
		this.aborted = aborted;
		this.attempts = attempts;
		this.usage = attempts.at(-1)?.usage;
	}
}

interface SummaryRequest extends SummaryCancellationOptions {
	model: Model<Api>;
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
	signal?: AbortSignal;
	thinkingLevel?: ThinkingLevel;
	streamFn?: StreamFn;
	retry?: RetryPolicy;
	callbacks?: RetryCallbacks;
	sessionId?: string;
}

export function summaryRequestTokens(prompt: string): number {
	return estimateRequestTokens({
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [{ role: "user", content: prompt, timestamp: 0 }],
	});
}

export function withAdditionalFocus(instructions: string, customInstructions?: string): string {
	return customInstructions ? `${instructions}\n\nAdditional focus: ${customInstructions}` : instructions;
}

function waitForCallback(callback: () => void | Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return Promise.resolve(callback());
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return callback();
			})
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

function cancellableCallbacks(
	callbacks: RetryCallbacks | undefined,
	signal: AbortSignal | undefined,
): RetryCallbacks | undefined {
	if (!callbacks || !signal) return callbacks;
	return {
		onRetryScheduled: (...args) => waitForCallback(() => callbacks.onRetryScheduled?.(...args), signal),
		onRetryAttemptStart: () => waitForCallback(() => callbacks.onRetryAttemptStart?.(), signal),
		onRetryFinished: (...args) => waitForCallback(() => callbacks.onRetryFinished?.(...args), signal),
	};
}

function scheduleTimer(expire: () => void, graceMs: number): () => void {
	const timer = setTimeout(expire, graceMs);
	return () => clearTimeout(timer);
}

function attemptFor(message: AssistantMessage): SummaryAttempt {
	return {
		provider: message.provider,
		model: message.responseModel ?? message.model,
		usage: structuredClone(message.usage),
	};
}

async function summarizeAttempt(
	open: () => ReturnType<StreamFn>,
	attempts: SummaryAttempt[],
	signal: AbortSignal | undefined,
	{ abortGraceMs, scheduleAbortGrace = scheduleTimer }: SummaryCancellationOptions,
): Promise<AssistantMessage> {
	const graceMs =
		abortGraceMs !== undefined && Number.isFinite(abortGraceMs)
			? Math.min(2_147_483_647, Math.max(0, abortGraceMs))
			: 1000;
	let cancelTimer: (() => void) | undefined;
	let latestUsage: SummaryAttempt | undefined;
	let observing = true;
	const { promise: deadline, reject: expire } = Promise.withResolvers<never>();
	const abort = () => {
		try {
			cancelTimer = scheduleAbortGrace(() => expire(signal?.reason), graceMs);
		} catch (error) {
			expire(error);
		}
	};
	if (signal?.aborted) abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const terminal = async () => {
		const stream = await open();
		if (!observing) throw signal?.reason;
		const observe = async () => {
			for await (const event of stream) {
				if (!observing) break;
				const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
				if (message.usage) latestUsage = attemptFor(message);
			}
		};
		const result = stream.result();
		// Observe partial usage until the terminal result or the cancellation deadline.
		return Promise.race([result, observe().then(() => result)]);
	};

	try {
		const result = await Promise.race([terminal(), deadline]);
		if (result.usage) latestUsage = attemptFor(result);
		return signal?.aborted ? { ...result, stopReason: "aborted" } : result;
	} finally {
		observing = false;
		signal?.removeEventListener("abort", abort);
		cancelTimer?.();
		if (latestUsage) attempts.push(latestUsage);
	}
}

export async function requestSummary(
	prompt: string,
	{
		model,
		apiKey,
		headers,
		env,
		signal,
		thinkingLevel,
		streamFn,
		retry,
		callbacks,
		sessionId,
		...cancellation
	}: SummaryRequest,
): Promise<{ text: string; usage: Usage } & SummaryAttempts> {
	const attempts: SummaryAttempt[] = [];
	try {
		signal?.throwIfAborted();
		if (!streamFn) throw new Error("Summarization requires a caller-supplied stream function");
		const remaining = model.contextWindow - summaryRequestTokens(prompt);
		if (remaining < 1) throw new Error("Summarization request exceeds the model context window");

		const options: SimpleStreamOptions = {
			apiKey,
			headers,
			env,
			signal,
			cacheRetention: "none",
			sessionId: sessionId ?? uuidv7(),
			maxTokens: Math.min(remaining, model.maxTokens),
			reasoning: model.reasoning && thinkingLevel !== "off" ? thinkingLevel : undefined,
		};
		const context = normalizeContext({
			systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
			messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: 0 }],
		});
		const response = await retryAssistantCall(
			async () => {
				signal?.throwIfAborted();
				return summarizeAttempt(() => streamFn(model, context, options), attempts, signal, cancellation);
			},
			retry,
			signal,
			cancellableCallbacks(callbacks, signal),
		);

		signal?.throwIfAborted();
		if (response.stopReason === "aborted") throw new SummarizationError("Summarization aborted", true, attempts);
		if (response.stopReason === "length")
			throw new Error("Summarization hit the token cap and returned an incomplete summary");
		if (response.stopReason === "toolUse" || response.content.some((block) => block.type === "toolCall")) {
			throw new Error("Summarization attempted to call a tool");
		}
		if (response.stopReason !== "stop") {
			throw new Error(response.errorMessage || `Summarization stopped with reason ${response.stopReason}`);
		}
		const text = contentText(response.content, "");
		if (!text.trim()) throw new Error("Summarization returned no text");
		return { text, usage: response.usage, attempts };
	} catch (error) {
		if (error instanceof SummarizationError) throw error;
		const aborted = signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
		const message = aborted ? "Summarization aborted" : error instanceof Error ? error.message : String(error);
		throw new SummarizationError(message, aborted, attempts, error);
	}
}

function historyPrompt(currentMessages: AgentMessage[], customInstructions?: string, previousSummary?: string): string {
	const instructions = previousSummary === undefined ? SUMMARIZATION_PROMPT : UPDATE_SUMMARIZATION_PROMPT;
	const previous =
		previousSummary === undefined ? "" : `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	return `<conversation>\n${serializeHistory(currentMessages)}\n</conversation>\n\n${previous}${withAdditionalFocus(instructions, customInstructions)}`;
}

/** The reserve argument is kept for pi callers. Model capacity bounds the actual output. */
export function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<Api>,
	reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cancellation?: SummaryCancellationOptions,
): Promise<{ text: string; usage: Usage } & SummaryAttempts> {
	return requestSummary(historyPrompt(currentMessages, customInstructions, previousSummary), {
		model,
		apiKey,
		headers,
		signal,
		thinkingLevel,
		streamFn,
		env,
		retry,
		callbacks,
		sessionId,
		...cancellation,
	});
}

export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<Api>,
	reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cancellation?: SummaryCancellationOptions,
): Promise<string> {
	const result = await generateSummaryWithUsage(
		currentMessages,
		model,
		reserveTokens,
		apiKey,
		headers,
		signal,
		customInstructions,
		previousSummary,
		thinkingLevel,
		streamFn,
		env,
		retry,
		callbacks,
		sessionId,
		cancellation,
	);
	if (signal?.aborted) throw new SummarizationError("Summarization aborted", true, result.attempts, signal.reason);
	return result.text;
}

export async function compact(
	preparation: CompactionPreparation & CompactionCheckpoint,
	model: Model<Api>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cancellation?: SummaryCancellationOptions,
): Promise<CompactionResult & CompactionCheckpoint & SummaryAttempts> {
	const { firstKeptEntryId, tokensBefore, previousSummary, turnPrefixMessages, messagesToSummarize, isSplitTurn } =
		preparation;
	if (!firstKeptEntryId) throw new Error("Compaction requires a first kept entry");
	const hasPrefix = isSplitTurn && turnPrefixMessages.length > 0;
	const prefixOnly = hasPrefix && messagesToSummarize.length === 0;
	const history = prefixOnly ? "" : historyPrompt(messagesToSummarize, customInstructions, previousSummary);
	const prefix = hasPrefix
		? `# Conversation\n${serializeHistory(turnPrefixMessages)}\n\n# Instructions\n${withAdditionalFocus(TURN_PREFIX_SUMMARIZATION_PROMPT, customInstructions)}`
		: "";
	const prompt =
		history && prefix
			? `${history}\n\n---\n\nWrite the history checkpoint above first, then write a separate section headed **Turn Context (split turn):** using only the conversation and instructions below.\n\n${prefix}`
			: history || prefix;
	const result = await requestSummary(prompt, {
		model,
		apiKey,
		headers,
		signal,
		thinkingLevel,
		streamFn,
		env,
		retry,
		callbacks,
		sessionId,
		...cancellation,
	});
	if (signal?.aborted) throw new SummarizationError("Summarization aborted", true, result.attempts, signal.reason);

	const details = fileDetails(preparation.fileOps);
	const summary = prefixOnly
		? `${previousSummary ?? "No prior history."}\n\n---\n\n**Turn Context (split turn):**\n\n${result.text}`
		: result.text;
	return {
		firstKeptEntryId,
		tokensBefore,
		usage: result.usage,
		attempts: result.attempts,
		details,
		summary: summary + formatFiles(details),
		previousCompactionId: preparation.previousCompactionId,
		systemMessage: preparation.systemMessage,
	};
}
