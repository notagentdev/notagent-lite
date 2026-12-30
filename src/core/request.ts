import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Context,
	getCurrentSystemMessage,
	type ImageContent,
	type Message,
	type Model,
	type SystemMessage,
	type TextContent,
	type Tool,
} from "@earendil-works/pi-ai";
import { isRecord } from "../config/index.ts";
import { pinFoldFrontier } from "../fold/index.ts";
import type { StreamOptions } from "../models/index.ts";
import type { BashExecutionMessage } from "../session/index.ts";
import { verifiedImage } from "../tools/index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";

function bashText(message: BashExecutionMessage): string {
	let text = `Ran \`${message.command}\`\n`;
	text += message.output ? `\`\`\`\n${message.output}\n\`\`\`\n` : "(no output)";
	if (message.cancelled) text += "\n\n(command cancelled)";
	else if (message.exitCode) text += `\n\nCommand exited with code ${message.exitCode}`;
	if (message.truncated) {
		const note = message.fullOutputPath
			? `. Full output: ${message.fullOutputPath}`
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

const checkedMcpImages = new WeakMap<ImageContent, ImageContent | TextContent>();

/** Older journals can contain undecodable MCP images. Repair only the outgoing copy. */
async function checkMcpImages(context: Context, signal?: AbortSignal): Promise<Context> {
	let messages: Message[] | undefined;
	for (const [index, message] of context.messages.entries()) {
		if (message.role !== "toolResult") continue;
		const { details } = message;
		if (!isRecord(details) || typeof details.server !== "string" || typeof details.tool !== "string") continue;
		let content: typeof message.content | undefined;
		for (const [i, block] of message.content.entries()) {
			if (block.type !== "image") continue;
			let checked = checkedMcpImages.get(block);
			if (!checked) {
				checked = (await verifiedImage(Buffer.from(block.data, "base64"), signal)) ?? {
					type: "text",
					text: "Unreadable MCP image omitted. The original is in the session journal.",
				};
				if (checked.type === "image" && checked.mimeType === block.mimeType && checked.data === block.data)
					checked = block;
				if (Object.isFrozen(block)) checkedMcpImages.set(block, checked);
			}
			if (checked !== block) {
				content ??= message.content.slice();
				content[i] = checked;
			}
		}
		if (content) {
			messages ??= context.messages.slice();
			messages[index] = { ...message, content };
		}
	}
	return messages ? { ...context, messages } : context;
}

export function streamRequest(
	generation: Generation,
	model: Model<string>,
	context: Context,
	options: StreamOptions = {},
	scope: "session" | "isolated" = "session",
) {
	if (scope === "isolated") return generation.models.streamSimple(model, context, options);
	const runner = generation.extensions;
	const { settings } = generation;
	const outgoing = (request: Context) => (settings.getBlockImages() ? withoutImages(request) : request);
	const { beforeDispatch } = options;
	return generation.models.streamSimple(model, outgoing(context), {
		...options,
		websocketConnectTimeoutMs: options.websocketConnectTimeoutMs ?? settings.getWebSocketConnectTimeoutMs(),
		beforeDispatch: async (route, request) => {
			const replaced = await beforeDispatch?.(route, request);
			return checkMcpImages(replaced ? outgoing(replaced) : request, options.signal);
		},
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
			const prior = generation.billing.pool(generation.model);
			const switched = generation.billing.observe(physical, response);
			if (switched || generation.billing.pool(generation.model) !== prior)
				generation.events.emit({
					type: "billing_changed",
					warning: switched
						? "Radius membership credits are exhausted. This model is now using pay-as-you-go credits."
						: undefined,
				});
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
