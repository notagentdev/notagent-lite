import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Context,
	getCurrentSystemMessage,
	type Message,
	type Model,
	type SystemMessage,
	type Tool,
} from "@earendil-works/pi-ai";
import { pinFoldFrontier } from "../fold/index.ts";
import type { StreamOptions } from "../models/index.ts";
import type { BashExecutionMessage } from "../session/index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";

function bashText(message: BashExecutionMessage): string {
	let text = `Ran \`${message.command}\`\n`;
	text += message.output ? `\`\`\`\n${message.output}\n\`\`\`\n` : "(no output)";
	if (message.cancelled) text += "\n\n(command cancelled)";
	else if (message.exitCode) text += `\n\nCommand exited with code ${message.exitCode}`;
	if (message.truncated) {
		const note = message.fullOutputPath
			? `. Full output: ${message.fullOutputPath}${message.fullOutputError ? ` (${message.fullOutputError})` : ""}`
			: message.fullOutputError
				? `. Could not save the full output: ${message.fullOutputError}`
				: "";
		text += `\n\n[Output truncated${note}]`;
	}
	return text;
}

function asUser(text: string, timestamp: number): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

/** Convert persisted custom roles while retaining the provider-native message blocks. */
export function convertToLlm(messages: readonly AgentMessage[]): Message[] {
	return messages.flatMap((message): Message[] => {
		switch (message.role) {
			case "bashExecution":
				return message.excludeFromContext ? [] : [asUser(bashText(message), message.timestamp)];
			case "custom":
				return [
					typeof message.content === "string"
						? asUser(message.content, message.timestamp)
						: { role: "user", content: message.content, timestamp: message.timestamp },
				];
			case "branchSummary":
				return [
					asUser(
						`The following is a summary of a branch that this conversation came back from:\n\n<summary>\n${message.summary}</summary>`,
						message.timestamp,
					),
				];
			case "compactionSummary":
				return [
					asUser(
						`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${message.summary}\n</summary>`,
						message.timestamp,
					),
				];
			default:
				return [message];
		}
	});
}

const BLOCKED_IMAGE = { type: "text" as const, text: "Image reading is disabled." };

/** The `images.blockImages` setting: no image reaches a provider, whether attached or read by a tool. */
function withoutImages(context: Context): Context {
	const messages = context.messages.map((message) => {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string")
			return message;
		if (!message.content.some(({ type }) => type === "image")) return message;
		const content = message.content
			.map((part) => (part.type === "image" ? BLOCKED_IMAGE : part))
			.filter((part, index, parts) => part !== BLOCKED_IMAGE || parts[index - 1] !== BLOCKED_IMAGE);
		return { ...message, content };
	});
	return { ...context, messages };
}

export function isContextMessage(message: AgentMessage): boolean {
	return message.role !== "assistant" || (message.stopReason !== "error" && message.stopReason !== "aborted");
}

export function projectSystemMessage(message: SystemMessage, hidden: ReadonlySet<string>): SystemMessage {
	if (hidden.size === 0 || (!message.toolsAdded && !message.toolsRemoved)) return message;
	const { toolsAdded, toolsRemoved, ...rest } = message;
	const added = toolsAdded?.filter(({ name }) => !hidden.has(name)) ?? [];
	const removed = toolsRemoved?.filter(({ name }) => !hidden.has(name)) ?? [];
	return {
		...rest,
		...(added.length ? { toolsAdded: added } : {}),
		...(removed.length ? { toolsRemoved: removed } : {}),
	};
}

export function sameNames(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	return left === right || (left.size === right.size && [...left].every((name) => right.has(name)));
}

export function forcedSystemHead(
	content: string,
	tools: Iterable<Tool>,
	timestamp: number,
	hidden: ReadonlySet<string>,
): SystemMessage {
	const toolsAdded = [...tools].filter(({ name }) => !hidden.has(name));
	return { role: "system", content, timestamp, ...(toolsAdded.length ? { toolsAdded } : {}) };
}

export function projectRequestSystem(
	messages: readonly AgentMessage[],
	hidden: ReadonlySet<string>,
	forced?: string,
): readonly AgentMessage[] {
	if (forced !== undefined) {
		const system = getCurrentSystemMessage(messages);
		const head = forcedSystemHead(forced, system?.toolsAdded ?? [], system?.timestamp ?? Date.now(), hidden);
		return [head, ...messages.filter(({ role }) => role !== "system")];
	}
	return hidden.size
		? messages.map((message) => (message.role === "system" ? projectSystemMessage(message, hidden) : message))
		: messages;
}

/**
 * How long a server may keep a connection open without output of the model. Longer than the limit for a connection
 * without any data, because a slow local model or a long hidden reasoning looks the same.
 */
const DEFAULT_EVENT_IDLE_MS = 900_000;

export function streamRequest(
	generation: Generation,
	model: Model<string>,
	context: Context,
	options: StreamOptions = {},
	scope: "session" | "isolated" = "session",
) {
	const { settings } = generation;
	const dataMs = settings.getConfiguredHttpIdleTimeoutMs();
	const idle = { dataMs, eventMs: dataMs ?? DEFAULT_EVENT_IDLE_MS };
	if (scope === "isolated") return generation.models.streamSimple(model, context, { ...options, idle });
	const runner = generation.extensions;
	const outgoing = (request: Context) => (settings.getBlockImages() ? withoutImages(request) : request);
	const { beforeDispatch } = options;
	return generation.models.streamSimple(model, outgoing(context), {
		...options,
		idle,
		websocketConnectTimeoutMs: options.websocketConnectTimeoutMs ?? settings.getWebSocketConnectTimeoutMs(),
		beforeDispatch:
			beforeDispatch &&
			(async (route, request) => {
				const replaced = await beforeDispatch(route, request);
				return replaced && outgoing(replaced);
			}),
		onPayload: async (payload, physical) => {
			const pinned = generation.folding ? pinFoldFrontier(payload, physical.api) : payload;
			const changed = await options.onPayload?.(pinned, physical);
			const input = changed === undefined ? pinned : changed;
			const replacement = await awaitPolicy(() => runner.emitBeforeProviderRequest(input), options.signal);
			options.signal?.throwIfAborted();
			return replacement === undefined ? input : replacement;
		},
		transformHeaders: async (headers) => {
			const input = (await options.transformHeaders?.(headers)) ?? headers;
			return awaitPolicy(() => runner.emitBeforeProviderHeaders(input), options.signal);
		},
		onResponse: async (response, physical) => {
			generation.notifyExtension({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
			await options.onResponse?.(response, physical);
		},
		onProviderStreamEvent: async (data, physical) => {
			generation.notifyExtension({
				type: "provider_stream_event",
				provider: physical.provider,
				api: physical.api,
				model: physical.id,
				data,
			});
			await options.onProviderStreamEvent?.(data, physical);
		},
	});
}
