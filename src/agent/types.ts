import type {
	AfterToolCallResult,
	AgentEvent,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	BeforeToolCallResult,
	ThinkingLevel,
	ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
	ToolResultMessage,
} from "@earendil-works/pi-ai";

type Awaitable<T> = T | PromiseLike<T>;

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

export type ExecutableTool = AgentTool<any>;

interface ToolCallContext {
	assistantMessage: AssistantMessage;
	toolCall: AgentToolCall;
	args: unknown;
}

export interface AfterToolContext extends ToolCallContext {
	result: Awaited<ReturnType<ExecutableTool["execute"]>>;
	isError: boolean;
}

export interface RunHost {
	/** Plan the request from committed state. Awaited cancellation-aware ports should honor the signal. */
	prepareRequest(signal: AbortSignal): Awaitable<PreparedRequest>;
	stream(model: Model<string>, context: Context, options: SimpleStreamOptions): Awaitable<AssistantMessageEventStream>;
	/** Time an aborted stream can still deliver its terminal response, in milliseconds. Defaults to 2,000. */
	abortGraceMs?: number;
	/** Schedule a grace period callback and return its cancellation function. */
	scheduleTimer?(callback: () => void, delayMs: number): () => void;
	/** Return the durable message, retaining its role and tool-exchange identity. */
	commit(message: AgentMessage): Awaitable<AgentMessage>;
	resolveTool(name: string): ExecutableTool | undefined;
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
	emit(event: AgentEvent): void | PromiseLike<void>;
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
