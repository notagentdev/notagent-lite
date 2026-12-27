import { addAbortListener } from "node:events";
import { type Context, contentText, retryAssistantCall, uuidv7 } from "@earendil-works/pi-ai";
import { Marked, stripTerminalSequences, type Token } from "@notagent-lite/tui";
import { getSupportedThinkingLevels } from "../models/index.ts";
import type { Generation } from "./generation.ts";
import { streamRequest } from "./request.ts";

const TITLE_MAX_CHARS = 36;
const PROMPT_MAX_BYTES = 960;
const FALLBACK_MAX_CHARS = 60;
const FALLBACK_INPUT_CHARS = 2_000;
const TITLE_INSTRUCTIONS =
	"Generate a concise, single-line task title of at most 36 characters and under five words where possible. " +
	"Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, " +
	"acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. " +
	"Do not use quotes, markdown, or trailing punctuation. Do not answer the request.";
const PROMPT_PREFIX = `${TITLE_INSTRUCTIONS}\n\nUser prompt:\n`;

// Match Rust's Unicode White_Space set for trimming and splitting.
function trimWhitespace(text: string): string {
	return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

function cleanTitleText(text: string): string {
	return stripTerminalSequences(text).replace(/[^\P{Cc}\p{White_Space}]/gu, "");
}

function singleLine(text: string): string {
	return trimWhitespace(text.replace(/\p{White_Space}+/gu, " "));
}

function takeCharacters(text: string, limit: number): string {
	let end = 0;
	for (const character of text) {
		if (limit-- === 0) break;
		end += character.length;
	}
	return text.slice(0, end);
}

function markdownText(tokens: Token[]): string {
	return tokens
		.map((token) => {
			switch (token.type) {
				case "html":
					return "";
				case "space":
				case "br":
				case "hr":
					return " ";
				case "list":
					return token.items.map((item: Token) => markdownText([item])).join("");
				case "heading":
				case "paragraph":
				case "list_item":
					return `${markdownText(token.tokens ?? [])} `;
				case "code":
					return `${token.text} `;
				default:
					if ("tokens" in token && token.tokens) return markdownText(token.tokens);
					return "text" in token && typeof token.text === "string" ? token.text : "";
			}
		})
		.join("");
}

export function fallbackThreadTitle(message: string): string | undefined {
	const excerpt = cleanTitleText(takeCharacters(trimWhitespace(message), FALLBACK_INPUT_CHARS));
	const title = singleLine(markdownText(new Marked({ gfm: false }).lexer(excerpt)));
	const bounded = takeCharacters(title, FALLBACK_MAX_CHARS);
	return bounded.length < title.length
		? `${trimWhitespace(takeCharacters(bounded, FALLBACK_MAX_CHARS - 1))}…`
		: bounded || undefined;
}

export function threadTitlePrompt(message: string): string {
	const text = trimWhitespace(message);
	let remaining = PROMPT_MAX_BYTES - Buffer.byteLength(PROMPT_PREFIX);
	let end = 0;
	for (const character of text) {
		remaining -= Buffer.byteLength(character);
		if (remaining < 0) break;
		end += character.length;
	}
	return PROMPT_PREFIX + text.slice(0, end);
}

export function parseThreadTitle(response: string): string | undefined {
	const clean = trimWhitespace(cleanTitleText(response));
	const unquoted = clean.replace(/^["'`“”‘’]+/, "");
	// The mark of the sentence can stand behind the closing quote.
	const end = unquoted === clean ? /["'`“”‘’]+$/ : /["'`“”‘’]+[.?!]*$/;
	const title = singleLine(unquoted.replace(end, ""))
		.replace(/[.?!]+$/, "")
		.trimEnd();
	return takeCharacters(title, TITLE_MAX_CHARS) || undefined;
}

export async function requestSessionTitle(
	generation: Generation,
	model: NonNullable<Generation["model"]>,
	message: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const context: Context = {
		messages: [{ role: "user", content: [{ type: "text", text: threadTitlePrompt(message) }], timestamp: 0 }],
	};
	const { apiKey, headers, env, baseUrl } = generation.summaryStreamOptions(model);
	const lowest = getSupportedThinkingLevels(model)[0];
	const options = {
		...generation.settings.getProviderRetrySettings(),
		apiKey,
		headers,
		env,
		baseUrl,
		signal,
		cacheRetention: "none" as const,
		sessionId: uuidv7(),
		reasoning: lowest === "off" ? undefined : lowest,
	};
	const response = await retryAssistantCall(
		async () => {
			signal.throwIfAborted();
			const aborted = Promise.withResolvers<never>();
			const listener = addAbortListener(signal, () => aborted.reject(signal.reason));
			try {
				const stream = streamRequest(generation, model, context, options, "isolated");
				return await Promise.race([stream.result(), aborted.promise]);
			} finally {
				listener[Symbol.dispose]();
			}
		},
		generation.settings.getRetrySettings(),
		signal,
	);
	if (response.stopReason === "stop" && !response.content.some((block) => block.type === "toolCall")) {
		return parseThreadTitle(contentText(response.content, ""));
	}
	return undefined;
}
