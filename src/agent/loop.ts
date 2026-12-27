import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEventStream, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { type AbortGrace, createAbortGrace } from "./abort-grace.ts";
import { createObserver } from "./observe.ts";
import { runTools } from "./tools.ts";
import type { InputReservation, RunEvent, RunHost, RunOutcome } from "./types.ts";

type MessageEvent = Extract<RunEvent, { type: "message_start" | "message_update" | "message_end" }>;

function markAborted(message: AssistantMessage): AssistantMessage {
	return message.stopReason === "aborted"
		? message
		: { ...message, stopReason: "aborted", errorMessage: message.errorMessage ?? "Request was aborted" };
}

function markFailed(message: AssistantMessage, error: unknown): AssistantMessage {
	return {
		...message,
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
	};
}

/** A server may omit call ids or publish each streaming update as a new object. Keep provider objects intact. */
function toolCallNames() {
	const ids = new Map<number, string>();
	const name = (block: ToolCall, index: number): ToolCall => {
		if (block.id) {
			ids.set(index, block.id);
			return block;
		}
		const id = ids.get(index) ?? `call_${randomUUID().replaceAll("-", "")}`;
		ids.set(index, id);
		return { ...block, id };
	};
	const apply = (message: AssistantMessage): AssistantMessage => {
		let content: AssistantMessage["content"] | undefined;
		for (const [index, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			const named = name(block, index);
			if (named !== block) {
				content ??= [...message.content];
				content[index] = named;
			}
		}
		return content ? { ...message, content } : message;
	};
	return { name, apply };
}

async function receiveAssistant(
	host: RunHost,
	signal: AbortSignal,
	grace: AbortGrace,
	emit: (event: MessageEvent) => void,
) {
	const request = await grace.wait(() => host.prepareRequest(signal));
	if (!request || signal.aborted) return undefined;

	let started = false;
	let partial: AssistantMessage | undefined;
	let response: AssistantMessageEventStream | undefined;
	const expired = grace.expired;
	const close = () => response?.end();
	const finalize = (message: AssistantMessage) => ({
		started,
		message: { ...(signal.aborted ? markAborted(message) : message), thinkingLevel: request.thinkingLevel },
	});

	const calls = toolCallNames();
	const textOnly = host.repeatBreaker?.needsTextReply;
	const receive = async () => {
		const stream = await host.stream(request.model, request.context, {
			...request.options,
			...(textOnly && { toolChoice: "none" }),
			signal,
			reasoning: request.thinkingLevel === "off" ? undefined : request.thinkingLevel,
		});
		if (expired.aborted) {
			stream.end();
			return undefined;
		}
		response = stream;
		for await (const event of stream) {
			if (expired.aborted) break;
			switch (event.type) {
				case "start":
					partial = calls.apply(event.partial);
					if (!started) {
						started = true;
						emit({ type: "message_start", message: { ...partial } });
					}
					break;
				case "done":
					return event.message;
				case "error":
					return event.error;
				default: {
					partial = calls.apply(event.partial);
					const update =
						event.type === "toolcall_end"
							? { ...event, partial, toolCall: calls.name(event.toolCall, event.contentIndex) }
							: { ...event, partial };
					if (started) emit({ type: "message_update", message: { ...partial }, assistantMessageEvent: update });
				}
			}
		}
		if (expired.aborted) return undefined;
		// Closing without a terminal result leaves pi-ai's result promise pending.
		return Promise.race([stream.result(), Promise.resolve(undefined)]);
	};

	expired.addEventListener("abort", close, { once: true });
	try {
		const responseMessage = await grace.wait(receive);
		if (responseMessage) {
			const message = calls.apply(responseMessage);
			if (
				textOnly &&
				message.stopReason !== "error" &&
				message.stopReason !== "aborted" &&
				(message.content.some((block) => block.type === "toolCall") ||
					!message.content.some((block) => block.type === "text" && block.text.trim()))
			) {
				return finalize(
					markFailed(message, "The model did not provide a text-only reply after twelve repeated tool calls."),
				);
			}
			return finalize(message);
		}
		if (signal.aborted) return partial ? finalize(structuredClone(partial)) : undefined;
		throw new Error("Provider stream closed without a final message");
	} catch (error) {
		if (signal.aborted) return partial ? finalize(structuredClone(partial)) : undefined;
		if (!started || !partial) throw error;
		return finalize(markFailed(structuredClone(partial), error));
	} finally {
		expired.removeEventListener("abort", close);
	}
}

export async function runLoop(host: RunHost, signal: AbortSignal): Promise<RunOutcome> {
	const messages: AgentMessage[] = [];
	const emit = createObserver<RunEvent>(
		(event) => host.emit(event),
		(error) => host.reportObserverError(error),
	);
	const grace = createAbortGrace(host, signal);
	const complete = (): RunOutcome => ({ status: "completed", messages });
	const abort = (): RunOutcome => ({ status: "aborted", messages });

	let turnMessage: AgentMessage | undefined;
	let toolResults: ToolResultMessage[] = [];
	const publishMessage = (event: MessageEvent) => {
		if (!turnMessage) {
			// An empty reservation or a request that fails before emitting has no visible turn.
			turnMessage = event.message;
			emit({ type: "turn_start" });
		} else if (event.message.role !== "toolResult") {
			turnMessage = event.message;
		}
		emit(event);
	};
	const endTurn = () => {
		if (!turnMessage) return;
		emit({ type: "turn_end", message: turnMessage, toolResults });
		turnMessage = undefined;
		toolResults = [];
	};

	const announce = (message: AgentMessage, started = false) => {
		messages.push(message);
		if (!started) publishMessage({ type: "message_start", message });
		publishMessage({ type: "message_end", message });
	};
	const admit = async (reservation: InputReservation) => {
		let delivered = false;
		try {
			for (const item of reservation.items) {
				if (signal.aborted) break;
				const committed = await host.commitInput(reservation, item.id, signal);
				if (committed === undefined) continue;
				announce(committed);
				delivered = true;
			}
		} finally {
			host.releaseInput(reservation);
		}
		return delivered;
	};

	const reserve = (needsRequest: boolean) => {
		if (signal.aborted) return undefined;
		const steering = host.reserveInput("steer");
		if (steering || needsRequest || signal.aborted) return steering;
		return host.reserveInput("followUp");
	};

	let pending: InputReservation | undefined;
	let needsRequest = true;
	emit({ type: "agent_start" });
	try {
		while (!signal.aborted) {
			if (host.prepareTurn) {
				const patch = await grace.wait(() => host.prepareTurn?.(signal));
				if (patch) announce(patch, true);
			}
			while (pending) {
				const reservation = pending;
				pending = undefined;
				if (await admit(reservation)) {
					needsRequest = true;
					break;
				}
				pending = reserve(needsRequest);
			}
			if (signal.aborted) return abort();
			if (!needsRequest) return complete();

			const response = await receiveAssistant(host, signal, grace, publishMessage);
			if (!response) return abort();

			const abortedResponse = signal.aborted || response.message.stopReason === "aborted";
			let message: AssistantMessage;
			try {
				const committed = await host.commit(abortedResponse ? markAborted(response.message) : response.message);
				if (committed.role !== "assistant") throw new Error("Assistant commit changed the message role");
				message = committed;
			} catch (error) {
				if (response.started) {
					publishMessage({ type: "message_end", message: markFailed(response.message, error), uncommitted: true });
				}
				throw error;
			}
			announce(message, response.started);

			const terminate =
				abortedResponse || message.stopReason === "error" || message.stopReason === "aborted"
					? false
					: await runTools(
							{ host, signal, grace, assistantMessage: message, emit, breaker: host.repeatBreaker },
							async (result) => {
								const committed = await host.commit(result);
								if (!matchesCall(result, committed))
									throw new Error("Tool result commit changed the tool call identity");
								toolResults.push(committed);
								announce(committed);
							},
						);
			const toolsNeedRequest = toolResults.length > 0 && !terminate;
			const decision = signal.aborted
				? undefined
				: await grace.wait(() => host.finishTurn?.({ message, toolResults: toolResults.slice() }, signal));
			endTurn();
			if (signal.aborted || abortedResponse || message.stopReason === "aborted") return abort();
			if (message.stopReason === "error") return { status: "error", message, messages };
			if (decision === "end") return complete();

			pending = host.repeatBreaker?.needsTextReply ? undefined : reserve(toolsNeedRequest);
			if (signal.aborted && pending) {
				host.releaseInput(pending);
				return abort();
			}
			needsRequest = toolsNeedRequest || decision === "continue";
			if (!pending && !needsRequest) return signal.aborted ? abort() : complete();
		}
		return abort();
	} catch (error) {
		return { status: "failed", error, messages };
	} finally {
		grace.dispose();
		endTurn();
		emit({ type: "agent_end", messages: messages.slice() });
	}
}

function matchesCall(result: ToolResultMessage, committed: AgentMessage): committed is ToolResultMessage {
	return (
		committed.role === "toolResult" &&
		result.toolCallId === committed.toolCallId &&
		result.toolName === committed.toolName
	);
}
