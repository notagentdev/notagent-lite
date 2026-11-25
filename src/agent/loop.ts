import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEventStream, ToolResultMessage } from "@earendil-works/pi-ai";
import { runTools } from "./tools.ts";
import type { InputReservation, RunHost, RunOutcome } from "./types.ts";

type MessageEvent = Extract<AgentEvent, { type: "message_start" | "message_update" | "message_end" }>;

function createObserver(host: RunHost): (event: AgentEvent) => void {
	const report = (error: unknown) => {
		try {
			const reporting = host.reportObserverError(error);
			if (reporting) void Promise.resolve(reporting).catch(() => undefined);
		} catch {
			// Error reporting itself is observational and cannot recursively report its own failure.
			return;
		}
	};
	return (event) => {
		try {
			const emitting = host.emit(event);
			if (emitting) void Promise.resolve(emitting).catch(report);
		} catch (error) {
			report(error);
		}
	};
}

function scheduleTimer(callback: () => void, delayMs: number): () => void {
	const timer = setTimeout(callback, delayMs);
	return () => clearTimeout(timer);
}

function markAborted(message: AssistantMessage): AssistantMessage {
	return message.stopReason === "aborted"
		? message
		: { ...message, stopReason: "aborted", errorMessage: message.errorMessage ?? "Request was aborted" };
}

async function receiveAssistant(host: RunHost, signal: AbortSignal, emit: (event: MessageEvent) => void) {
	const request = await host.prepareRequest(signal);
	if (signal.aborted) return undefined;
	let response: AssistantMessageEventStream | undefined;
	let cancelTimer: (() => void) | undefined;
	let expired = false;
	const deadline = Promise.withResolvers<undefined>();
	const onAbort = () => {
		const expire = () => {
			expired = true;
			response?.end();
			deadline.resolve(undefined);
		};
		const delay = host.abortGraceMs ?? 2000;
		cancelTimer = host.scheduleTimer ? host.scheduleTimer(expire, delay) : scheduleTimer(expire, delay);
	};
	signal.addEventListener("abort", onAbort, { once: true });
	let started = false;
	let partial: AssistantMessage | undefined;
	const finalize = (message: AssistantMessage) => ({
		started,
		message: { ...(signal.aborted ? markAborted(message) : message), thinkingLevel: request.thinkingLevel },
	});
	try {
		const opening = Promise.resolve(
			host.stream(request.model, request.context, {
				...request.options,
				signal,
				reasoning: request.thinkingLevel === "off" ? undefined : request.thinkingLevel,
			}),
		).then((stream) => {
			if (expired) {
				stream.end();
				return undefined;
			}
			response = stream;
			return stream;
		});
		const stream = await Promise.race([opening, deadline.promise]);
		if (!stream || expired) return undefined;
		for await (const event of stream) {
			if (expired) break;
			switch (event.type) {
				case "start":
					started = true;
					partial = event.partial;
					emit({ type: "message_start", message: { ...event.partial } });
					break;
				case "done":
					return finalize(event.message);
				case "error":
					return finalize(event.error);
				default:
					partial = event.partial;
					if (started) emit({ type: "message_update", message: { ...event.partial }, assistantMessageEvent: event });
			}
		}
		// A stream may close via end(message) without a terminal event. A closed stream
		// with no result is a failed port, even though pi-ai's result promise stays pending.
		const message = await Promise.race([stream.result(), Promise.resolve(undefined)]);
		if (message) return finalize(message);
		if (signal.aborted) return partial ? finalize(structuredClone(partial)) : undefined;
		throw new Error("Provider stream closed without a final message");
	} finally {
		signal.removeEventListener("abort", onAbort);
		cancelTimer?.();
	}
}

export async function runLoop(host: RunHost, signal: AbortSignal): Promise<RunOutcome> {
	const messages: AgentMessage[] = [];
	const emit = createObserver(host);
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

			let response: Awaited<ReturnType<typeof receiveAssistant>>;
			try {
				response = await receiveAssistant(host, signal, publishMessage);
			} catch (error) {
				if (signal.aborted) return abort();
				throw error;
			}
			if (!response) return abort();

			const abortedResponse = signal.aborted || response.message.stopReason === "aborted";
			const message = await host.commit(abortedResponse ? markAborted(response.message) : response.message);
			if (message.role !== "assistant") throw new Error("Assistant commit changed the message role");
			announce(message, response.started);

			const terminate =
				abortedResponse || message.stopReason === "error" || message.stopReason === "aborted"
					? false
					: await runTools({ host, signal, assistantMessage: message, emit }, async (result) => {
							const committed = await host.commit(result);
							if (!matchesCall(result, committed)) throw new Error("Tool result commit changed the tool call identity");
							toolResults.push(committed);
							announce(committed);
						});
			const toolsNeedRequest = toolResults.length > 0 && !terminate;
			const decision = signal.aborted
				? undefined
				: await host.finishTurn?.({ message, toolResults: toolResults.slice() }, signal);
			endTurn();
			if (signal.aborted || abortedResponse || message.stopReason === "aborted") return abort();
			if (message.stopReason === "error") return { status: "error", message, messages };
			if (decision === "end") return complete();

			pending = reserve(toolsNeedRequest);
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
