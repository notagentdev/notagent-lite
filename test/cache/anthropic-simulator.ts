/**
 * SIMULATION — test support only. A loopback HTTP server that speaks enough of Anthropic's Messages API for
 * pi-ai's real Anthropic adapter (`POST /v1/messages`, `stream: true`, SSE) and bills every request by the
 * prompt-cache rules Anthropic documents. It is not Anthropic and proves nothing about a real provider's
 * tokenizer, routing or cache eviction; it proves what a client's requests cost *if* the documented rules hold.
 *
 * Source of every rule below: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 * (formerly docs.anthropic.com/en/docs/build-with-claude/prompt-caching), read on 2026-11-25.
 *
 * Token estimate (deterministic, stated): a block counts ceil(n / 4) tokens, n being the UTF-16 length of its
 * content: the text of a text block, the joined texts of a tool_result, name + compact JSON input of a tool_use,
 * the compact JSON of a tool declaration, 4800 per image. This is the same rule notagent-lite's own estimate uses
 * (`src/session/tokens.ts`), so differences between what the fold tool reports and what is billed here come
 * from which blocks are re-sent, plus at most one token of rounding per block, never from a tokenizer.
 *
 * Readings chosen where the documentation leaves a detail open, each the one less favourable to caching:
 * - A block whose prefix is shorter than the model's minimum is neither written nor read.
 * - An entry's lifetime is extended only by a request that reads it or carries a breakpoint exactly on it,
 *   never by a request that merely passes over it inside a longer prefix.
 * - Every part of the request that the documentation lists as invalidating (model, tool_choice, thinking) is
 *   part of every entry's key, so any change to them misses everything.
 * Readings that are not open: `cache_control` markers themselves are not part of the cached content (the
 * documented multi-turn pattern moves the breakpoint every turn and still hits), and a string `content` is the
 * documented shorthand for one text block.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** One tool call the scripted model makes. */
export interface ScriptedToolCall {
	name: string;
	input: Record<string, unknown>;
}

/** What the scripted model answers to one request. */
export interface ScriptedReply {
	text?: string;
	toolCalls?: ScriptedToolCall[];
}

export type JsonObject = Record<string, unknown>;

/** A request as the simulator received it: its arrival index and the parsed body. */
export interface SimulatedRequest {
	index: number;
	body: JsonObject;
}

/** Answers each request in arrival order; may inspect the body to react to reminders and tool results. */
export type Script = (request: SimulatedRequest) => ScriptedReply;

export interface CacheUsage {
	input_tokens: number;
	cache_read_input_tokens: number;
	cache_creation_input_tokens: number;
	output_tokens: number;
}

/** One block of the cached prefix, in prefix order (tools, system, messages). */
export interface PrefixBlock {
	/** "tool", "system", or the message role. */
	source: string;
	/** Index of the message in `messages`, -1 for tools and system. */
	messageIndex: number;
	block: JsonObject;
	tokens: number;
	/** Tokens of every block up to and including this one. */
	cumulative: number;
}

/** A billed request: when it arrived, its blocks, where the cache read ended, and the usage it reported. */
export interface BilledRequest {
	rawBody: Buffer;
	index: number;
	at: number;
	body: JsonObject;
	blocks: PrefixBlock[];
	/** Index of the last block read from cache, -1 when nothing was read. */
	readEnd: number;
	usage: CacheUsage;
	/** Ids of the tool_use blocks this request answered with. */
	toolUseIds: string[];
}

export interface SimulatorOptions {
	script: Script;
	/** Simulated time that passes after each request (generation plus tool execution), in milliseconds. */
	stepMs: number;
}

export interface AnthropicSimulator {
	/** Base URL to configure as the Anthropic provider's `baseUrl`. */
	url: string;
	requests: BilledRequest[];
	/** Every request the simulation refused or failed to answer, with the message it sent back. */
	errors: string[];
	/** The simulated clock in milliseconds; only {@link advance} and requests move it. */
	now(): number;
	advance(ms: number): void;
	close(): Promise<void>;
}

/**
 * "Minimum cacheable prompt length" ("Cache limitations"): "Shorter prompts cannot be cached, even if marked
 * with `cache_control`." Only the models these tests use; an unknown model is rejected rather than guessed.
 */
const MINIMUM_CACHEABLE_TOKENS: Readonly<Record<string, number>> = {
	"claude-sonnet-4-6": 1024,
	"claude-sonnet-4-5": 1024,
	"claude-opus-4-6": 4096,
	"claude-haiku-4-5": 4096,
};

/** "The lookback window is 20 blocks. The system checks at most 20 positions for each breakpoint." */
const LOOKBACK_POSITIONS = 20;

/** "You can define up to 4 cache breakpoints." */
const MAX_BREAKPOINTS = 4;

/** "By default, the cache has a 5-minute lifetime"; "ttl": "1h" selects the 1-hour duration. */
const TTL_MS: Readonly<Record<string, number>> = { "5m": 5 * 60_000, "1h": 60 * 60_000 };

const TOOL_GROUPED = new Set(["tool_use", "tool_result"]);

class RequestError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objects(value: unknown): JsonObject[] {
	if (!Array.isArray(value)) return [];
	return value.filter(isObject);
}

function contentBlocks(content: unknown): JsonObject[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return objects(content);
}

function withoutMarker(block: JsonObject): JsonObject {
	const { cache_control: marker, ...rest } = block;
	return marker === undefined ? block : rest;
}

function textOf(blocks: unknown): string {
	return contentBlocks(blocks)
		.map((block) => (typeof block.text === "string" ? block.text : ""))
		.join("");
}

function contentLength(block: JsonObject, source: string): number {
	if (source === "tool") return JSON.stringify(block).length;
	switch (block.type) {
		case "text":
			return typeof block.text === "string" ? block.text.length : 0;
		case "image":
			return 4800;
		case "tool_use":
			return String(block.name).length + JSON.stringify(block.input ?? {}).length;
		case "tool_result":
			return textOf(block.content).length;
		default:
			return JSON.stringify(block).length;
	}
}

export function estimateBlockTokens(block: JsonObject, source: string): number {
	return Math.ceil(contentLength(withoutMarker(block), source) / 4);
}

/** Every block of the prefix in the documented order: "`tools`, `system`, and `messages` (in that order)". */
export function prefixBlocks(body: JsonObject): PrefixBlock[] {
	const raw: Omit<PrefixBlock, "cumulative">[] = [];
	const push = (source: string, messageIndex: number, block: JsonObject) =>
		raw.push({ source, messageIndex, block, tokens: estimateBlockTokens(block, source) });
	for (const tool of objects(body.tools)) push("tool", -1, tool);
	for (const block of contentBlocks(body.system)) push("system", -1, block);
	objects(body.messages).forEach((message, index) => {
		for (const block of contentBlocks(message.content)) push(String(message.role), index, block);
	});
	let cumulative = 0;
	return raw.map((block) => {
		cumulative += block.tokens;
		return { ...block, cumulative };
	});
}

/**
 * Lookback positions: "consecutive tool_use blocks and consecutive tool_result blocks each count as one
 * position". Returns the position index of every block.
 */
function positions(blocks: readonly PrefixBlock[]): number[] {
	let position = -1;
	return blocks.map((current, index) => {
		const previous = blocks[index - 1];
		const grouped =
			previous !== undefined &&
			previous.messageIndex === current.messageIndex &&
			current.messageIndex >= 0 &&
			previous.block.type === current.block.type &&
			TOOL_GROUPED.has(String(current.block.type));
		if (!grouped) position++;
		return position;
	});
}

/**
 * "Marking a block with `cache_control` writes exactly one cache entry: a hash of the prefix ending at that
 * block." The hash chains every earlier block, so it identifies the whole prefix; "changes at each level
 * invalidate that level and all subsequent levels" follows from it. The key also covers the settings the
 * invalidation table lists.
 */
function prefixHashes(body: JsonObject, blocks: readonly PrefixBlock[]): string[] {
	let hash = createHash("sha256")
		.update(JSON.stringify([body.model, body.tool_choice ?? null, body.thinking ?? null]))
		.digest("hex");
	let previousMessage = Number.NaN;
	return blocks.map(({ source, messageIndex, block }) => {
		// A block that opens a message differs from the same block continuing the previous message.
		const opens = messageIndex !== previousMessage;
		previousMessage = messageIndex;
		hash = createHash("sha256")
			.update(hash)
			.update(JSON.stringify([source, opens, withoutMarker(block)]))
			.digest("hex");
		return hash;
	});
}

interface Breakpoint {
	index: number;
	ttlMs: number;
}

function breakpoints(blocks: readonly PrefixBlock[]): Breakpoint[] {
	const found: Breakpoint[] = [];
	blocks.forEach(({ block }, index) => {
		const marker = block.cache_control;
		if (marker === undefined) return;
		if (!isObject(marker) || marker.type !== "ephemeral") {
			throw new RequestError(400, `cache_control must be {"type":"ephemeral"}`);
		}
		const ttl = marker.ttl === undefined ? "5m" : String(marker.ttl);
		const ttlMs = TTL_MS[ttl];
		if (ttlMs === undefined) throw new RequestError(400, `unsupported cache_control.ttl ${ttl}`);
		found.push({ index, ttlMs });
	});
	if (found.length > MAX_BREAKPOINTS) {
		throw new RequestError(
			400,
			`A maximum of ${MAX_BREAKPOINTS} blocks with cache_control may be provided. Found ${found.length}.`,
		);
	}
	// Mixing durations: longer-lived entries must come before shorter-lived ones.
	for (let i = 1; i < found.length; i++) {
		const previous = found[i - 1];
		const current = found[i];
		if (previous && current && current.ttlMs > previous.ttlMs) {
			throw new RequestError(400, "a 1h cache_control entry must not come after a 5m entry");
		}
	}
	return found;
}

interface CacheEntry {
	expiresAt: number;
	ttlMs: number;
}

/** The cache of one simulated account: prefix hash to entry. */
class PromptCache {
	readonly #entries = new Map<string, CacheEntry>();

	#live(hash: string, at: number): CacheEntry | undefined {
		const entry = this.#entries.get(hash);
		if (entry === undefined) return undefined;
		if (entry.expiresAt > at) return entry;
		this.#entries.delete(hash);
		return undefined;
	}

	/** Bills one request at time `at` and updates the entries; returns the usage and where the read ended. */
	bill(body: JsonObject, blocks: readonly PrefixBlock[], at: number) {
		const model = String(body.model);
		const minimum = MINIMUM_CACHEABLE_TOKENS[model];
		if (minimum === undefined) throw new RequestError(404, `model: ${model} is not simulated`);
		const marks = breakpoints(blocks);
		const hashes = prefixHashes(body, blocks);
		const position = positions(blocks);
		const cumulative = (index: number) => (index < 0 ? 0 : (blocks[index]?.cumulative ?? 0));
		const cacheable = (index: number) => cumulative(index) >= minimum;

		// "Cache reads look backward for entries that prior requests wrote": per breakpoint, at most 20
		// positions counting the breakpoint itself; "if the system finds no matching entry in that window,
		// checking stops". The longest hit over all breakpoints is read.
		let readEnd = -1;
		for (const mark of marks) {
			const oldest = (position[mark.index] ?? 0) - (LOOKBACK_POSITIONS - 1);
			for (let index = mark.index; index > readEnd && (position[index] ?? -1) >= oldest; index--) {
				const hash = hashes[index];
				if (hash !== undefined && cacheable(index) && this.#live(hash, at)) {
					readEnd = index;
					break;
				}
			}
		}

		// "The lifetime is measured from the start of the request that writes or reads the cache entry" and
		// "the cache is refreshed for no additional cost each time the cached content is used".
		const readHash = hashes[readEnd];
		const readEntry = readHash === undefined ? undefined : this.#live(readHash, at);
		if (readEntry) readEntry.expiresAt = Math.max(readEntry.expiresAt, at + readEntry.ttlMs);
		let written = -1;
		for (const mark of marks) {
			const hash = hashes[mark.index];
			if (hash === undefined || !cacheable(mark.index)) continue;
			const existing = this.#live(hash, at);
			const ttlMs = Math.max(existing?.ttlMs ?? 0, mark.ttlMs);
			this.#entries.set(hash, { ttlMs, expiresAt: Math.max(existing?.expiresAt ?? 0, at + mark.ttlMs) });
			written = Math.max(written, mark.index);
		}

		// "total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens";
		// creation covers "new tokens being written to cache (at cache breakpoints)", input_tokens only "the
		// portion after your last cache breakpoint".
		const total = cumulative(blocks.length - 1);
		const read = cumulative(readEnd);
		const creation = Math.max(0, cumulative(written) - read);
		return {
			readEnd,
			usage: {
				cache_read_input_tokens: read,
				cache_creation_input_tokens: creation,
				input_tokens: total - read - creation,
			},
		};
	}
}

function sse(response: ServerResponse, event: string, data: JsonObject): void {
	response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function outputTokens(reply: ScriptedReply): number {
	const calls = (reply.toolCalls ?? []).map(({ name, input }) => name.length + JSON.stringify(input).length);
	return Math.ceil(((reply.text?.length ?? 0) + calls.reduce((sum, length) => sum + length, 0)) / 4) || 1;
}

/** Streams a reply as the Messages API does: message_start, content blocks, message_delta, message_stop. */
function streamReply(
	response: ServerResponse,
	id: string,
	model: string,
	reply: ScriptedReply,
	usage: CacheUsage,
	toolUseIds: string[],
): void {
	response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const { output_tokens: output, ...input } = usage;
	sse(response, "message_start", {
		type: "message_start",
		message: {
			id,
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { ...input, output_tokens: 1 },
		},
	});
	let index = 0;
	if (reply.text !== undefined) {
		sse(response, "content_block_start", {
			type: "content_block_start",
			index,
			content_block: { type: "text", text: "" },
		});
		sse(response, "content_block_delta", {
			type: "content_block_delta",
			index,
			delta: { type: "text_delta", text: reply.text },
		});
		sse(response, "content_block_stop", { type: "content_block_stop", index });
		index++;
	}
	(reply.toolCalls ?? []).forEach((call, callIndex) => {
		sse(response, "content_block_start", {
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", id: toolUseIds[callIndex], name: call.name, input: {} },
		});
		sse(response, "content_block_delta", {
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
		});
		sse(response, "content_block_stop", { type: "content_block_stop", index });
		index++;
	});
	const stop = reply.toolCalls?.length ? "tool_use" : "end_turn";
	sse(response, "message_delta", {
		type: "message_delta",
		delta: { stop_reason: stop, stop_sequence: null },
		usage: { ...input, output_tokens: output },
	});
	sse(response, "message_stop", { type: "message_stop" });
	response.end();
}

async function readBody(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	const rawBody = Buffer.concat(chunks);
	const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
	if (!isObject(parsed)) throw new RequestError(400, "request body must be a JSON object");
	return { body: parsed, rawBody };
}

function sendError(response: ServerResponse, status: number, message: string): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
}

/** Starts the simulation on a free loopback port. */
export async function startAnthropicSimulator(options: SimulatorOptions): Promise<AnthropicSimulator> {
	const cache = new PromptCache();
	const requests: BilledRequest[] = [];
	const errors: string[] = [];
	let clock = 0;
	let toolUses = 0;

	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const path = new URL(request.url ?? "/", "http://simulator").pathname;
		if (request.method !== "POST" || path !== "/v1/messages") {
			throw new RequestError(404, `${request.method} ${path} is not simulated`);
		}
		const { body, rawBody } = await readBody(request);
		if (body.stream !== true) throw new RequestError(400, "the simulation only answers stream: true");
		const blocks = prefixBlocks(body);
		const at = clock;
		const { readEnd, usage } = cache.bill(body, blocks, at);
		const index = requests.length;
		const reply = options.script({ index, body });
		const toolUseIds = (reply.toolCalls ?? []).map(() => `toolu_sim_${++toolUses}`);
		const billed = { ...usage, output_tokens: outputTokens(reply) };
		requests.push({ index, at, body, rawBody, blocks, readEnd, usage: billed, toolUseIds });
		clock += options.stepMs;
		streamReply(response, `msg_sim_${index}`, String(body.model), reply, billed, toolUseIds);
	};

	const server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			const status = error instanceof RequestError ? error.status : 500;
			const message = error instanceof Error ? error.message : String(error);
			errors.push(message);
			sendError(response, status, message);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the simulator has no TCP address");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		errors,
		now: () => clock,
		advance: (ms) => {
			clock += ms;
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}
