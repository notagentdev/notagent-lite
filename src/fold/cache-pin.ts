import { isFoldSummaryText } from "./message.ts";
import { isPackedText } from "./pack.ts";

/** Anthropic accepts at most four cache breakpoints per request. */
const MAX_BREAKPOINTS = 4;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The blocks of a system list, a tool list or a message's content array; a string content has none. */
function blocksOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function messageBlocks(message: unknown): unknown[] {
	return isObject(message) ? blocksOf(message.content) : [];
}

function markerOf(block: unknown): unknown {
	return isObject(block) ? block.cache_control : undefined;
}

function isSummaryBlock(block: unknown): boolean {
	return isObject(block) && block.type === "text" && typeof block.text === "string" && isFoldSummaryText(block.text);
}

function isPackedBlock(block: unknown): boolean {
	if (!isObject(block) || block.type !== "tool_result") return false;
	const [first] = blocksOf(block.content);
	const text = isObject(first) ? first.text : block.content;
	return typeof text === "string" && isPackedText(text);
}

/** The next fold cuts right behind a summary, and the next packing starts behind the last packed result. */
function isFrontier(block: unknown): boolean {
	return isSummaryBlock(block) || isPackedBlock(block);
}

/** Every block that can carry a breakpoint: system blocks, tool declarations, message content blocks. */
function markableBlocks(payload: JsonObject, messages: readonly unknown[]): unknown[] {
	return [...blocksOf(payload.system), ...blocksOf(payload.tools), ...messages.flatMap(messageBlocks)];
}

/** The breakpoint to copy: the newest one in the conversation, else one on the system prompt or tools. */
function referenceMarker(payload: JsonObject, messages: readonly unknown[]): unknown {
	const conversation = messages.flatMap(messageBlocks).findLast((block) => markerOf(block) !== undefined);
	if (conversation !== undefined) return markerOf(conversation);
	const frame = [...blocksOf(payload.system), ...blocksOf(payload.tools)];
	return markerOf(frame.find((block) => markerOf(block) !== undefined));
}

/**
 * Pins one extra prompt-cache breakpoint on the newest fold summary or packed result in an Anthropic messages
 * payload, as pi-ai builds it (`api === "anthropic-messages"`). Everything up to and including that block stays
 * byte-identical until the next plain fold or packing, which cuts behind it; with the pin every request refreshes
 * that cache entry, so it is still warm when the change lands. pi-ai's own conversation breakpoint sits only on the last user
 * message and moves away from the cut.
 *
 * The pin copies the payload's own breakpoint object, so its lifetime matches. The payload is returned
 * unchanged when the API is another one, when it carries no breakpoint at all (caching disabled), when it
 * already has four, when neither is present, or when its shape is not the expected one; the function
 * never throws. It returns a new object and does not modify its argument.
 *
 * Not covered: OpenAI-style providers cache prefixes automatically and need no breakpoint; Bedrock's
 * `cachePoint` blocks are a different format and are not handled. pi-ai also turns a user message given as
 * a string back into a bare string once its moving marker leaves it, on every request with or without folds;
 * that is pi-ai's behaviour and is not changed here.
 */
export function pinFoldFrontier(payload: unknown, api: string): unknown {
	if (api !== "anthropic-messages" || !isObject(payload) || !Array.isArray(payload.messages)) return payload;
	const messages: unknown[] = payload.messages;
	const marker = referenceMarker(payload, messages);
	const breakpoints = markableBlocks(payload, messages).filter((block) => markerOf(block) !== undefined).length;
	if (marker === undefined || breakpoints >= MAX_BREAKPOINTS) return payload;
	const messageIndex = messages.findLastIndex((message) => messageBlocks(message).some(isFrontier));
	const message = messages[messageIndex];
	if (!isObject(message) || !Array.isArray(message.content)) return payload;
	const content: unknown[] = message.content;
	const blockIndex = content.findLastIndex(isFrontier);
	const block = content[blockIndex];
	if (!isObject(block) || block.cache_control !== undefined) return payload;
	const pinnedContent = content.with(blockIndex, { ...block, cache_control: marker });
	return { ...payload, messages: messages.with(messageIndex, { ...message, content: pinnedContent }) };
}
