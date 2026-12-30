import type {
	AfterToolCallResult,
	AgentEvent,
	AgentToolCall,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type ToolResultMessage, validateToolArguments } from "@earendil-works/pi-ai";
import type { AbortGrace } from "./abort-grace.ts";
import { type RepeatBreaker, withReminder } from "./repeat-breaker.ts";
import type { ExecutableTool, RunHost, ToolExecutionResult } from "./types.ts";

type ToolResult = ToolExecutionResult;
type Emit = (event: AgentEvent) => void;
type CommitResult = (message: ToolResultMessage) => Promise<void>;

interface Batch {
	breaker?: RepeatBreaker;
	host: RunHost;
	signal: AbortSignal;
	grace: AbortGrace;
	assistantMessage: AssistantMessage;
	emit: Emit;
}

interface Call {
	toolCall: AgentToolCall;
	tool: ExecutableTool | undefined;
}

interface FinalCall {
	message: ToolResultMessage;
	terminate: boolean;
}

type PreparedCall = FinalCall | (() => Promise<FinalCall>);

function failure(error: unknown, wasAborted = false): ToolResult {
	return {
		content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
		details: wasAborted ? { aborted: true } : {},
		isError: true,
	};
}

function aborted(): ToolResult {
	return failure("Operation aborted", true);
}

function applyOverrides(result: ToolResult, overrides: AfterToolCallResult): ToolResult {
	// A key that is present replaces the value, also with undefined or null: that is how a hook clears a field.
	const updated = { ...result, ...overrides, content: overrides.content ?? result.content };
	// Structured content describes the content it came with; replaced content without its own invalidates it.
	if (overrides.content !== undefined && !("structuredContent" in overrides)) delete updated.structuredContent;
	return updated;
}

function finishCall(batch: Batch, toolCall: AgentToolCall, result?: ToolResult, durationMs?: number): FinalCall {
	const { id: toolCallId, name: toolName } = toolCall;
	const { host, assistantMessage, emit } = batch;
	const timestamp = host.clock?.now() ?? assistantMessage.timestamp;
	const finalized = result ?? aborted();
	const isError = finalized.isError === true;
	const timing = durationMs === undefined ? {} : { durationMs };
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: finalized.content ?? [],
		details: finalized.details,
		usage: finalized.usage,
		...(finalized.nestedCalls ? { nestedCalls: finalized.nestedCalls } : {}),
		isError,
		timestamp,
		...timing,
	};
	const terminate = finalized.terminate === true;
	emit({ type: "tool_execution_end", toolCallId, toolName, result: finalized, isError, ...timing });
	return { message, terminate };
}

async function prepareCall(batch: Batch, { toolCall, tool }: Call, handoff: string | undefined): Promise<PreparedCall> {
	const { id: toolCallId, name: toolName, arguments: rawArgs } = toolCall;
	const { emit, signal, assistantMessage, host } = batch;
	emit({ type: "tool_execution_start", toolCallId, toolName, args: rawArgs });

	if (signal.aborted) return finishCall(batch, toolCall);
	if (handoff) return finishCall(batch, toolCall, failure(handoff));
	if (assistantMessage.stopReason === "length") {
		return finishCall(
			batch,
			toolCall,
			failure(`Tool call "${toolName}" was truncated at the output token limit. Re-issue it with complete arguments.`),
		);
	}
	if (!tool)
		return finishCall(batch, toolCall, failure(host.missingToolError?.(toolName) ?? `Tool ${toolName} not found`));

	let args: unknown;
	let policy: Awaited<ReturnType<NonNullable<RunHost["beforeToolCall"]>>>;
	try {
		const preparedArgs = tool.prepareArguments ? tool.prepareArguments(rawArgs) : rawArgs;
		args = validateToolArguments(tool, { ...toolCall, arguments: preparedArgs });
		policy = signal.aborted
			? undefined
			: await batch.grace.wait(() => host.beforeToolCall?.({ assistantMessage, toolCall, args }, signal));
	} catch (error) {
		return finishCall(batch, toolCall, signal.aborted ? undefined : failure(error));
	}
	if (signal.aborted) return finishCall(batch, toolCall);
	if (policy?.block) {
		return finishCall(batch, toolCall, {
			...failure(policy.reason || "Tool execution was blocked"),
			terminate: policy.terminate,
		});
	}

	return async () => {
		if (signal.aborted) return finishCall(batch, toolCall);
		const { result, durationMs } = await executeCall(batch, toolCall, tool, args);
		return finishCall(batch, toolCall, result, durationMs);
	};
}

async function executeCall(batch: Batch, toolCall: AgentToolCall, tool: ExecutableTool, args: unknown) {
	const { host, signal, assistantMessage, emit } = batch;
	const { id: toolCallId, name: toolName } = toolCall;
	let result: ToolResult;
	let updating = true;
	const started = host.clock?.monotonicNow();
	try {
		const onUpdate: AgentToolUpdateCallback = (partialResult) => {
			if (!updating || signal.aborted) return;
			emit({ type: "tool_execution_update", toolCallId, toolName, args: toolCall.arguments, partialResult });
		};
		result = tool.executeForRun
			? await tool.executeForRun(host.toolExecution, toolCallId, args, signal, onUpdate)
			: await tool.execute(toolCallId, args, signal, onUpdate);
		if (!result) result = signal.aborted ? aborted() : failure("Tool did not return a result");
	} catch (error) {
		result = failure(error, signal.aborted);
	} finally {
		updating = false;
	}
	const durationMs = started === undefined ? undefined : Math.round((host.clock?.monotonicNow() ?? started) - started);

	if (!signal.aborted && host.afterToolCall) {
		try {
			const overrides = await batch.grace.wait(() =>
				host.afterToolCall?.(
					{ assistantMessage, toolCall, args, result, isError: result.isError === true, durationMs },
					signal,
				),
			);
			if (!signal.aborted && overrides) result = applyOverrides(result, overrides);
		} catch (error) {
			if (!signal.aborted) result = { ...failure(error), nestedCalls: result.nestedCalls };
		}
	}
	return { result, durationMs };
}

export async function runTools(batch: Batch, commit: CommitResult) {
	const { host, signal, assistantMessage } = batch;
	const calls: Call[] = [];
	for (const toolCall of assistantMessage.content) {
		if (toolCall.type !== "toolCall") continue;
		const tool =
			signal.aborted || assistantMessage.stopReason === "length" ? undefined : host.resolveTool(toolCall.name);
		calls.push({ toolCall, tool });
	}

	const handoff = batch.breaker?.takeHandoff(calls.length > 0);
	const reminders = handoff ? undefined : batch.breaker?.observe(calls.map((c) => c.toolCall));
	let terminate = calls.length > 0;
	const record = async (call: FinalCall) => {
		const reminder = reminders?.get(call.message.toolCallId);
		await commit(reminder ? withReminder(call.message, reminder) : call.message);
		terminate &&= call.terminate;
	};

	if (
		assistantMessage.stopReason === "length" ||
		host.toolExecution === "sequential" ||
		calls.some(({ tool }) => tool?.executionMode === "sequential")
	) {
		for (const call of calls) {
			const prepared = await prepareCall(batch, call, handoff);
			await record(typeof prepared === "function" ? await prepared() : prepared);
		}
	} else {
		const prepared: PreparedCall[] = [];
		for (const call of calls) prepared.push(await prepareCall(batch, call, handoff));
		// Even an unexpected port failure cannot leave a peer executing after agent_end.
		const settled = await Promise.allSettled(prepared.map((entry) => (typeof entry === "function" ? entry() : entry)));
		for (const outcome of settled) {
			if (outcome.status === "rejected") throw outcome.reason;
			await record(outcome.value);
		}
	}
	return terminate;
}
