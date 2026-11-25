import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessageEventStream,
	CacheRetention,
	Model,
	StreamOptions,
	Tool,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createContextFoldToolDefinition } from "../../src/fold/index.ts";
import { TEST_MODEL_ID, toLlm } from "./fixtures.ts";

/**
 * Provider request payloads, built by pi-ai's own adapters without a network. Each adapter builds its
 * request body and hands it to the `onPayload` option before sending; the callback records it and throws,
 * which ends the stream with an error before any connection is made.
 */
export interface Adapter {
	api: Api;
	/** Field of the payload that carries the conversation. */
	messagesField: "messages" | "input";
	stream: (context: TranscriptContext, options: StreamOptions) => AssistantMessageEventStream;
}

function model<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return {
		id: TEST_MODEL_ID,
		name: "fold test model",
		api,
		provider,
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 8_000,
	};
}

const anthropicModel = model("anthropic-messages", "anthropic", "https://api.anthropic.com");
const completionsModel = model("openai-completions", "openai", "https://api.openai.com/v1");
const responsesModel = model("openai-responses", "openai", "https://api.openai.com/v1");

export const ADAPTERS: Adapter[] = [
	{
		api: "anthropic-messages",
		messagesField: "messages",
		stream: (context, options) => streamAnthropic(anthropicModel, context, options),
	},
	{
		api: "openai-completions",
		messagesField: "messages",
		stream: (context, options) => streamCompletions(completionsModel, context, options),
	},
	{
		api: "openai-responses",
		messagesField: "input",
		stream: (context, options) => streamResponses(responsesModel, context, options),
	},
];

export const SYSTEM_PROMPT = "You are a test agent.";

const foldTool = createContextFoldToolDefinition(undefined);
export const TOOLS: Tool[] = [
	{
		name: "grep",
		description: "Search files.",
		parameters: { type: "object", properties: { pattern: { type: "string" } } },
	},
	{ name: foldTool.name, description: foldTool.description, parameters: foldTool.parameters },
];

export const SESSION_ID = "fold-session";

/** The serialized request body as a plain JSON object. */
export type Payload = Record<string, unknown>;

/**
 * Where the system prompt and tools come from: a fixed frame given beside the messages, or only the system
 * messages persisted in the transcript itself.
 */
export type FrameSource = "fixed" | "transcript";

export async function buildPayload(
	adapter: Adapter,
	messages: readonly AgentMessage[],
	cacheRetention: CacheRetention = "short",
	frameSource: FrameSource = "fixed",
): Promise<Payload> {
	const context = normalizeContext(
		frameSource === "fixed"
			? { systemPrompt: SYSTEM_PROMPT, tools: TOOLS, messages: toLlm(messages) }
			: { messages: toLlm(messages) },
	);
	let captured: string | undefined;
	const events = adapter.stream(context, {
		apiKey: "test-key",
		sessionId: SESSION_ID,
		cacheRetention,
		onPayload: (payload) => {
			captured = JSON.stringify(payload);
			throw new Error("payload captured");
		},
	});
	const result = await events.result();
	if (captured === undefined) throw new Error(`no payload was built: ${result.errorMessage ?? result.stopReason}`);
	const parsed: unknown = JSON.parse(captured);
	if (!isPayload(parsed)) throw new Error("payload is not an object");
	return parsed;
}

function isPayload(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The conversation items of a payload, each serialized on its own. */
export function conversation(adapter: Adapter, payload: Payload): string[] {
	const items = payload[adapter.messagesField];
	if (!Array.isArray(items)) throw new Error(`payload has no ${adapter.messagesField} array`);
	return items.map((item) => JSON.stringify(item));
}

/** Every payload field except the conversation, serialized: system prompt, tools, routing key, options. */
export function frame(adapter: Adapter, payload: Payload): string {
	return JSON.stringify(Object.entries(payload).filter(([key]) => key !== adapter.messagesField));
}
