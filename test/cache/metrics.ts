import type { BilledRequest } from "./anthropic-simulator.ts";

/** Anthropic's price ratios against an uncached input token: cache read 0.1, 5-minute cache write 1.25. */
export const PRICE = { read: 0.1, write: 1.25, input: 1 } as const;

export interface Totals {
	requests: number;
	read: number;
	write: number;
	input: number;
	/** cache_read / (cache_read + cache_creation + input) over all requests. */
	hitRate: number;
	/** Input-token equivalents at {@link PRICE}. */
	cost: number;
}

export function promptTokens(request: BilledRequest): number {
	const { usage } = request;
	return usage.cache_read_input_tokens + usage.cache_creation_input_tokens + usage.input_tokens;
}

export function costOf(request: BilledRequest): number {
	const { usage } = request;
	return (
		PRICE.read * usage.cache_read_input_tokens +
		PRICE.write * usage.cache_creation_input_tokens +
		PRICE.input * usage.input_tokens
	);
}

export function totals(requests: readonly BilledRequest[]): Totals {
	const read = requests.reduce((sum, request) => sum + request.usage.cache_read_input_tokens, 0);
	const write = requests.reduce((sum, request) => sum + request.usage.cache_creation_input_tokens, 0);
	const input = requests.reduce((sum, request) => sum + request.usage.input_tokens, 0);
	const cost = requests.reduce((sum, request) => sum + costOf(request), 0);
	return { requests: requests.length, read, write, input, hitRate: read / (read + write + input), cost };
}

/** Whole-task TD1 accounting, including scripted model output on every request. */
export function taskBill(requests: readonly BilledRequest[]) {
	const t = totals(requests);
	return {
		requests: t.requests,
		tokens: t.input + t.read + t.write + requests.reduce((n, r) => n + r.usage.output_tokens, 0),
		cost: Number(t.cost.toFixed(2)),
	};
}

/** Tokens of the tool declarations and the system prompt: the part of the prefix before the conversation. */
export function frameTokens(request: BilledRequest): number {
	return request.blocks.findLast((block) => block.messageIndex < 0)?.cumulative ?? 0;
}

/** Tokens up to and including block `index`, 0 before the first block. */
export function tokensThrough(request: BilledRequest, index: number): number {
	return index < 0 ? 0 : (request.blocks[index]?.cumulative ?? 0);
}

/** Index of the block that carries the summary of fold `foldId`. */
export function summaryIndex(request: BilledRequest, foldId: string): number {
	const index = request.blocks.findIndex(
		({ block }) => typeof block.text === "string" && block.text.startsWith(`[Folded context ${foldId}:`),
	);
	if (index < 0) throw new Error(`request ${request.index} carries no summary of ${foldId}`);
	return index;
}

/** Index of the tool_use block with id `toolUseId`. */
export function toolUseIndex(request: BilledRequest, toolUseId: string): number {
	const index = request.blocks.findIndex(({ block }) => block.type === "tool_use" && block.id === toolUseId);
	if (index < 0) throw new Error(`request ${request.index} carries no tool_use ${toolUseId}`);
	return index;
}

/**
 * What a request re-sent without the cache up to and including a given tool call, excluding the given
 * summary block: the part a fold tool message reports, measured on the bill. Everything after the call (its
 * result, later prompts) did not exist when the tool computed its number.
 */
export function billedRewriteThrough(request: BilledRequest, toolUseId: string, excludedSummary?: number): number {
	const summary = excludedSummary === undefined ? 0 : (request.blocks[excludedSummary]?.tokens ?? 0);
	return tokensThrough(request, toolUseIndex(request, toolUseId)) - request.usage.cache_read_input_tokens - summary;
}

/** Number of blocks between the end of the cache read and a tool call, inclusive. */
export function blocksThrough(request: BilledRequest, toolUseId: string): number {
	return toolUseIndex(request, toolUseId) - request.readEnd;
}

export function formatRow(name: string, run: Totals, baseline?: Totals): string {
	const change = baseline ? ((run.cost - baseline.cost) / baseline.cost) * 100 : undefined;
	const delta = change === undefined ? "–" : `${change > 0 ? "+" : ""}${change.toFixed(1)} %`;
	return [
		name,
		run.requests,
		run.read,
		run.write,
		run.input,
		`${(run.hitRate * 100).toFixed(1)} %`,
		Math.round(run.cost),
		delta,
	].join(" | ");
}
