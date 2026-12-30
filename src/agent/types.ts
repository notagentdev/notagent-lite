import type {
	AfterToolCallResult,
	AgentEvent,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	BeforeToolCallResult,
	ThinkingLevel,
	ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	NestedToolCalls,
	SimpleStreamOptions,
	ToolResultMessage,
} from "@earendil-works/pi-ai";

import type { RepeatBreaker } from "./repeat-breaker.ts";

export type Awaitable<T> = T | PromiseLike<T>;

export type InputKind = "steer" | "followUp";
export type InputMode = "all" | "one-at-a-time";
export type InputState = "queued" | "reserved" | "committed" | "cancelled";

export interface InputItem<State extends InputState = InputState> {
	readonly id: number;
	readonly kind: InputKind;
	readonly message: AgentMessage;
	readonly state: State;
}

export interface InputReservation {
	readonly kind: InputKind;
	readonly items: readonly InputItem<"reserved">[];
}

export type InputQueueUpdate = { readonly pendingCount: number } & (
	| { readonly type: "enqueue" | "cancel"; readonly kind: InputKind; readonly id: number }
	| { readonly type: "commit"; readonly kind: InputKind; readonly id?: number }
	| { readonly type: "reserve" | "release"; readonly kind: InputKind }
	| { readonly type: "clear" }
);

export interface PreparedRequest {
	model: Model<string>;
	thinkingLevel: ThinkingLevel;
	context: Context;
	options: Omit<SimpleStreamOptions, "signal" | "reasoning">;
}

export interface RunTurn {
	message: AssistantMessage;
	toolResults: ToolResultMessage[];
}

export type ToolExecutionResult = AgentToolCallOutcome["result"] & { nestedCalls?: NestedToolCalls };

export type ExecutableTool = AgentTool<any> & {
	/** Lets a host tool inherit the run's execution policy for its nested calls. */
	executeForRun?(
		executionMode: ToolExecutionMode | undefined,
		...args: Parameters<AgentTool["execute"]>
	): Promise<ToolExecutionResult>;
};

interface ToolCallContext {
	assistantMessage: AssistantMessage;
	toolCall: AgentToolCall;
	args: unknown;
}

export interface AfterToolContext extends ToolCallContext {
	result: Awaited<ReturnType<ExecutableTool["execute"]>>;
	isError: boolean;
	/** The run time of the tool without its policies. */
	durationMs?: number;
}

type MessageEndEvent = Extract<AgentEvent, { type: "message_end" }>;

/** A streamed message can close for observers even when its journal commit fails. */
export type RunEvent = Exclude<AgentEvent, MessageEndEvent> | (MessageEndEvent & { readonly uncommitted?: true });

export interface RunHost {
	repeatBreaker?: RepeatBreaker;
	/** Plan the request from committed state. Awaited cancellation-aware ports should honor the signal. */
	prepareTurn?(signal: AbortSignal): Awaitable<AgentMessage | undefined>;
	prepareRequest(signal: AbortSignal): Awaitable<PreparedRequest>;
	stream(model: Model<string>, context: Context, options: SimpleStreamOptions): Awaitable<AssistantMessageEventStream>;
	/** Time after abort for request, stream, and policy callbacks to settle. Defaults to 2,000 ms. */
	abortGraceMs?: number;
	/** Schedule a grace period callback and return its cancellation function. */
	scheduleTimer?(callback: () => void, delayMs: number): () => void;
	/** Return the durable message, retaining its role and tool-exchange identity. */
	commit(message: AgentMessage): Awaitable<AgentMessage>;
	resolveTool(name: string): ExecutableTool | undefined;
	missingToolError?(name: string): string | undefined;
	/** The host can read its current transcript when building a policy context. */
	beforeToolCall?(call: ToolCallContext, signal: AbortSignal): Awaitable<BeforeToolCallResult | undefined>;
	afterToolCall?(call: AfterToolContext, signal: AbortSignal): Awaitable<AfterToolCallResult | undefined>;
	finishTurn?(turn: RunTurn, signal: AbortSignal): Awaitable<"continue" | "end" | undefined>;
	reserveInput(kind: InputKind): InputReservation | undefined;
	/**
	 * Admit a single reserved item atomically with respect to cancellation and clear, then
	 * durably record it before returning the committed message. Return undefined if the
	 * signal or reservation prevents admission. Release can restore the unadmitted items.
	 */
	commitInput(reservation: InputReservation, id: number, signal: AbortSignal): Awaitable<AgentMessage | undefined>;
	releaseInput(reservation: InputReservation): void;
	emit(event: RunEvent): void | PromiseLike<void>;
	reportObserverError(error: unknown): void | PromiseLike<void>;
	toolExecution?: ToolExecutionMode;
	/** Without a clock, tool messages use the requesting assistant's timestamp and omit duration. */
	clock?: { now(): number; monotonicNow(): number };
}

export type RunOutcome = { messages: AgentMessage[] } & (
	| { status: "completed" }
	| { status: "aborted" }
	| { status: "error"; message: AssistantMessage }
	| { status: "failed"; error: unknown }
);
