import { randomUUID } from "node:crypto";
import {
	type AssistantMessage,
	type Context,
	contentText,
	type Message,
	type Model,
	retryAssistantCall,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import type { JudgeAnswer, JudgeRequest } from "../hooks/index.ts";
import { findExactModelReferenceMatch, getSupportedThinkingLevels, VIRTUAL_MODEL_API } from "../models/index.ts";
import { recordAttempts } from "./compaction-control.ts";
import type { Generation } from "./generation.ts";
import { convertToLlm, isContextMessage, streamRequest } from "./request.ts";
import { errorText } from "./retry.ts";

const MAX_AGENT_TURNS = 50;
const AGENT_TOOLS = ["read", "grep", "find", "ls"] as const;
const ANSWER_FORMAT =
	"The hook text is a condition that must hold or a rule about what to block. " +
	'Answer with one JSON object and nothing else: {"ok": true} when the condition holds or the rule blocks nothing, ' +
	'or {"ok": false, "reason": "<what is missing or wrong>"} otherwise.';
const PROMPT_INSTRUCTIONS =
	`You evaluate a hook of a coding agent. The user message holds the hook text and the hook input as JSON. ${ANSWER_FORMAT} ` +
	'Add "impossible": true when the condition can never be met in this session.';
const AGENT_INSTRUCTIONS =
	"You verify a hook of a coding agent. The user message holds the hook text and the hook input as " +
	`JSON. Inspect files with the tools when you need evidence. You cannot change anything. ${ANSWER_FORMAT}`;

function readAnswer(text: string): JudgeAnswer {
	const json = /\{[\s\S]*\}/.exec(text)?.[0];
	let value: unknown;
	try {
		value = json === undefined ? undefined : JSON.parse(json);
	} catch {
		value = undefined;
	}
	if (typeof value !== "object" || value === null || !("ok" in value) || typeof value.ok !== "boolean")
		throw new Error("The model did not answer with the expected JSON object");
	return {
		ok: value.ok,
		...("reason" in value && typeof value.reason === "string" ? { reason: value.reason } : {}),
		...("impossible" in value && value.impossible === true ? { impossible: true } : {}),
	};
}

function judgeModel(generation: Generation, reference: string | undefined): Model<string> {
	if (reference !== undefined) {
		const { model: current } = generation;
		const model =
			(current && generation.models.getModel(current.provider, reference)) ??
			findExactModelReferenceMatch(reference, generation.models.getModels());
		if (!model) throw new Error(`Unknown hook model "${reference}"`);
		return model;
	}
	const { model } = generation;
	const physical = model?.api === VIRTUAL_MODEL_API ? generation.dispatchedModel : model;
	if (!physical) throw new Error("No model selected");
	return physical;
}

async function request(
	generation: Generation,
	model: Model<string>,
	context: Context,
	signal: AbortSignal,
): Promise<AssistantMessage> {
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
		sessionId: randomUUID(),
		reasoning: lowest === "off" ? undefined : lowest,
	};
	const response = await retryAssistantCall(
		async () => {
			signal.throwIfAborted();
			return (await streamRequest(generation, model, context, options, "isolated")).result();
		},
		generation.settings.getRetrySettings(),
		signal,
	);
	await generation.writes.run(() =>
		recordAttempts(generation, "hook", [{ provider: model.provider, model: model.id, usage: response.usage }]),
	);
	if (response.stopReason === "error" || response.stopReason === "aborted")
		throw new Error(response.errorMessage ?? `The model request was ${response.stopReason}`);
	return response;
}

/** The conversation so far, for the events whose condition is about the whole task. */
function transcript(generation: Generation): Message[] {
	return convertToLlm(generation.project().messages.filter(isContextMessage)).filter(({ role }) => role !== "system");
}

/** Answers a `prompt` hook with one request, or an `agent` hook with read-only tools. */
export async function judgeHook(
	generation: Generation,
	{ handler, prompt, event }: JudgeRequest,
	signal: AbortSignal,
): Promise<JudgeAnswer> {
	const model = judgeModel(generation, handler.model);
	const agent = handler.type === "agent";
	const tools = agent ? AGENT_TOOLS.flatMap((name) => generation.catalog.getCallable(name) ?? []) : [];
	const history = event === "Stop" ? contextText(transcript(generation)) : "";
	const text = history ? `<conversation>\n${history}\n</conversation>\n\n${prompt}` : prompt;
	const messages: Message[] = [
		{
			role: "system",
			content: agent ? AGENT_INSTRUCTIONS : PROMPT_INSTRUCTIONS,
			...(tools.length
				? { toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }
				: {}),
			timestamp: 0,
		},
		{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
	];
	for (let turn = 0; turn < (agent ? MAX_AGENT_TURNS : 1); turn++) {
		const response = await request(generation, model, { messages }, signal);
		const calls = response.content.filter((block) => block.type === "toolCall");
		if (!calls.length) return readAnswer(contentText(response.content, ""));
		messages.push(response);
		messages.push(
			...(await Promise.all(
				calls.map(async (call): Promise<ToolResultMessage> => {
					const base = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, timestamp: Date.now() };
					const failed = (error: unknown): ToolResultMessage => ({
						...base,
						content: [{ type: "text", text: errorText(error) }],
						isError: true,
					});
					const tool = tools.find(({ name }) => name === call.name);
					if (!tool) return failed(`Tool ${call.name} not found`);
					try {
						const prepared = tool.prepareArguments?.(call.arguments) ?? call.arguments;
						const args = validateToolArguments(tool, { ...call, arguments: { ...prepared } });
						const result = await tool.execute(`hook-${randomUUID()}`, args, signal);
						return { ...base, content: result.content, isError: result.isError === true };
					} catch (error) {
						signal.throwIfAborted();
						return failed(error);
					}
				}),
			)),
		);
	}
	throw new Error(`The hook agent gave no answer within ${MAX_AGENT_TURNS} turns`);
}

const MAX_HISTORY_CHARS = 100_000;

function contextText(messages: readonly Message[]): string {
	const text = messages
		.map((message) => {
			const content = typeof message.content === "string" ? message.content : contentText(message.content, "\n");
			return content.trim() ? `[${message.role}]\n${content}` : "";
		})
		.filter(Boolean)
		.join("\n\n");
	return text.length > MAX_HISTORY_CHARS ? `[…]\n${text.slice(-MAX_HISTORY_CHARS)}` : text;
}
