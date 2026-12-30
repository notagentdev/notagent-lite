import type { AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, RuntimeEvent, SessionRuntime } from "../core/index.ts";
import type { OutputWriter } from "./output.ts";
import { type OneShotOptions, runInitialPrompts } from "./print.ts";

type Delta<T> = T extends { partial: unknown } ? Omit<T, "partial"> : T;
type JsonAssistantMessageEvent =
	| Delta<Exclude<AssistantMessageEvent, { type: "toolcall_start" }>>
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string };
type JsonMessageUpdate = { type: "message_update"; usage: Usage; assistantMessageEvent: JsonAssistantMessageEvent };
type MessageEnd = Extract<AgentSessionEvent, { type: "message_end" }> & { readonly uncommitted?: true };
export type JsonAgentSessionEvent =
	| Exclude<AgentSessionEvent, { type: "message_update" | "message_end" }>
	| JsonMessageUpdate
	| MessageEnd;

function assistantDelta(event: AssistantMessageEvent): JsonAssistantMessageEvent {
	if (event.type === "toolcall_start") {
		const block = event.partial.content[event.contentIndex];
		if (block?.type !== "toolCall") throw new Error("Missing tool call in toolcall_start event.");
		return { type: event.type, contentIndex: event.contentIndex, id: block.id, toolName: block.name };
	}
	if (!("partial" in event)) return event;
	const { partial, ...delta } = event;
	return delta;
}

export function toJsonEvent(event: AgentSessionEvent | MessageEnd): JsonAgentSessionEvent {
	if (event.type !== "message_update") return event;
	if (event.message.role !== "assistant") throw new Error("Expected assistant message in message_update event.");
	return {
		type: event.type,
		usage: event.message.usage,
		assistantMessageEvent: assistantDelta(event.assistantMessageEvent),
	};
}

export function createJsonEventMapper(runtime: Pick<SessionRuntime, "getQueueSnapshot">) {
	return (event: RuntimeEvent): JsonAgentSessionEvent | undefined => {
		if ("diagnostic" in event) return;
		switch (event.type) {
			case "tool_execution_args":
			case "extension_error":
			case "observer_error":
			case "background_tasks_changed":
			case "billing_changed":
			case "hook_message":
			case "hook_status":
			case "terminal_sequence":
			case "session_recovered":
				return;
			case "queue_changed":
				if (event.change.type === "reserve" || event.change.type === "release") return;
				return { type: "queue_update", ...queueText(runtime.getQueueSnapshot()) };
			default:
				return toJsonEvent(event);
		}
	};
}

export function queueText({ steering, followUp }: ReturnType<SessionRuntime["getQueueSnapshot"]>) {
	return {
		steering: steering.map(({ text }) => text),
		followUp: followUp.map(({ text }) => text),
	};
}

export function jsonEventWriter(output: OutputWriter, onError: (error: unknown) => void, runtime: SessionRuntime) {
	const mapEvent = createJsonEventMapper(runtime);
	return (event: RuntimeEvent): void => {
		try {
			const record = mapEvent(event);
			if (record) void output.write(`${JSON.stringify(record)}\n`).catch(onError);
		} catch (error) {
			onError(error);
		}
	};
}

/** CLI hosts can install the observer before session_start so those events are also streamed. */
export async function runJsonMode(
	runtime: SessionRuntime,
	options: OneShotOptions & { observingStartup?: boolean },
): Promise<number> {
	let unsubscribe: (() => void) | undefined;
	let failure: unknown;
	if (!options.observingStartup) {
		const onError = (error: unknown) => {
			failure ??= error;
			void runtime.abort().catch((abortError: unknown) => {
				failure ??= abortError;
			});
		};
		const header = runtime.sessionManager.getHeader();
		if (header) void options.output.write(`${JSON.stringify(header)}\n`).catch(onError);
		unsubscribe = runtime.subscribe(jsonEventWriter(options.output, onError, runtime));
	}
	try {
		const last = await runInitialPrompts(runtime, options);
		await options.output.drain();
		if (failure !== undefined) throw failure;
		return last.exitCode;
	} finally {
		unsubscribe?.();
	}
}
