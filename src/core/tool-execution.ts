import { isDeepStrictEqual } from "node:util";
import type { AgentTool, AgentToolCall, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { type Usage, validateToolArguments } from "@earendil-works/pi-ai";
import type { AfterToolContext, RunHost } from "../agent/index.ts";
import type { ExecuteToolOptions, ToolCallEvent, ToolResultEvent } from "../extensions/index.ts";
import { combineUsage, ShellToolError } from "../tools/index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { errorText } from "./retry.ts";

type Result = AgentToolCallOutcome["result"];

function inputObject(input: unknown): Record<string, unknown> {
	return typeof input === "object" && input !== null && !Array.isArray(input)
		? Object.fromEntries(Object.entries(input))
		: {};
}

function fields(toolCall: Pick<AgentToolCall, "id" | "name">, args: unknown, parentToolCallId?: string) {
	return { toolCallId: toolCall.id, toolName: toolCall.name, input: inputObject(args), parentToolCallId };
}

function hookFields(toolCall: Pick<AgentToolCall, "id" | "name">, args: unknown) {
	return { tool_call_id: toolCall.id, tool_name: toolCall.name, tool_input: args };
}

export async function beforeTool(
	generation: Generation,
	toolCall: AgentToolCall,
	args: unknown,
	signal: AbortSignal,
	parent?: string,
): Promise<Awaited<ReturnType<NonNullable<RunHost["beforeToolCall"]>>>> {
	const event: ToolCallEvent = { type: "tool_call", ...fields(toolCall, args, parent) };
	const policy = await awaitPolicy(() => generation.extensions.emitToolCall(event), signal);
	if (policy?.block) return { block: true, reason: policy.reason, terminate: policy.terminate };
	if (typeof args === "object" && args !== null) {
		for (const name of Object.keys(args)) if (!Object.hasOwn(event.input, name)) Reflect.deleteProperty(args, name);
		Object.assign(args, event.input);
	}
	signal.throwIfAborted();
	const verdict = await generation.hook({ event: "PreToolUse", ...hookFields(toolCall, args) }, signal);
	if (verdict?.status === "completed" && verdict.decision === "deny")
		return { block: true, reason: verdict.reason, terminate: true };
	if (verdict?.status === "completed" && verdict.decision === "ask") {
		const reason = verdict.reason ?? `Approval needed: ${toolCall.name}`;
		const approved =
			generation.extensions.hasUI() &&
			(await awaitPolicy(
				() => generation.extensions.getUIContext().confirm("Allow tool execution?", reason, { signal }),
				signal,
			));
		if (!approved) return { block: true, reason, terminate: true };
	}
	if ((toolCall.name === "write" || toolCall.name === "edit") && !isDeepStrictEqual(args, toolCall.arguments))
		generation.events.emit({ type: "tool_execution_args", toolCallId: toolCall.id, toolName: toolCall.name, args });
	return undefined;
}

export async function afterTool(
	generation: Generation,
	toolCall: AgentToolCall,
	args: unknown,
	result: Result,
	signal: AbortSignal,
	parent?: string,
): Promise<Awaited<ReturnType<NonNullable<RunHost["afterToolCall"]>>>> {
	const event: ToolResultEvent = {
		type: "tool_result",
		...fields(toolCall, args, parent),
		content: result.content,
		details: result.details,
		isError: result.isError === true,
		usage: result.usage,
		structuredContent: result.structuredContent,
	};
	const changed = await awaitPolicy(() => generation.extensions.emitToolResult(event), signal);
	generation.observeHook(
		{
			event: (changed?.isError ?? event.isError) ? "PostToolUseFailure" : "PostToolUse",
			...hookFields(toolCall, args),
			content: changed?.content ?? result.content,
		},
		generation.signal,
	);
	return changed;
}

function failure(error: unknown): Result {
	return { content: [{ type: "text", text: errorText(error) }], details: {}, isError: true };
}

export async function nestedTool(
	generation: Generation,
	parent: string,
	toolCallId: string,
	name: string,
	args: unknown,
	options: ExecuteToolOptions,
): Promise<AgentToolCallOutcome> {
	const toolCall: AgentToolCall = {
		type: "toolCall",
		id: toolCallId,
		name,
		arguments: inputObject(args) as AgentToolCall["arguments"],
	};
	const identity = { toolCallId, toolName: name, parentToolCallId: parent };
	const runSignal = generation.signal;
	const signal =
		options.signal && runSignal
			? AbortSignal.any([options.signal, runSignal])
			: (options.signal ?? runSignal ?? new AbortController().signal);
	const report = (error: unknown) => generation.events.emit({ type: "observer_error", error });
	generation.notify({ type: "tool_execution_start", ...identity, args });
	let result: Result;
	let durationMs: number | undefined;
	try {
		signal.throwIfAborted();
		const tool = generation.catalog.getCallable(name);
		if (!tool) throw new Error(`Tool ${name} is not callable`);
		if (typeof args !== "object" || args === null || Array.isArray(args))
			throw new Error(`Tool ${name} arguments must be an object`);
		const input = validateToolArguments(tool, {
			...toolCall,
			arguments: (tool.prepareArguments?.(toolCall.arguments) ?? toolCall.arguments) as AgentToolCall["arguments"],
		});
		const policy = await beforeTool(generation, toolCall, input, signal, parent);
		signal.throwIfAborted();
		if (policy?.block) {
			result = { ...failure(policy.reason ?? "Tool execution was blocked"), terminate: policy.terminate };
		} else {
			let updating = true;
			const started = performance.now();
			try {
				result = await tool.execute(toolCallId, input, signal, (partialResult) => {
					if (!updating || signal.aborted) return;
					generation.notify({ type: "tool_execution_update", ...identity, args, partialResult });
					try {
						void Promise.resolve(options.onUpdate?.(partialResult)).catch(report);
					} catch (error) {
						report(error);
					}
				});
			} catch (error) {
				result = failure(error);
			} finally {
				updating = false;
				durationMs = Math.round(performance.now() - started);
			}
			if (!signal.aborted) {
				const changed = await afterTool(generation, toolCall, input, result, signal, parent);
				if (changed) {
					result = { ...result, ...changed, content: changed.content ?? result.content };
					if (changed.content !== undefined && !("structuredContent" in changed)) delete result.structuredContent;
				}
			}
		}
	} catch (error) {
		result = failure(error);
	}
	const isError = result.isError === true;
	generation.notify({ type: "tool_execution_end", ...identity, result, isError, durationMs });
	return { result, isError, toolCall, durationMs };
}

export function toolHooks(generation: Generation): Pick<RunHost, "beforeToolCall" | "afterToolCall"> {
	return {
		beforeToolCall: ({ toolCall, args }, signal) => beforeTool(generation, toolCall, args, signal),
		afterToolCall: ({ toolCall, args, result, isError }: AfterToolContext, signal) =>
			afterTool(generation, toolCall, args, { ...result, isError }, signal),
	};
}

interface NestedWork {
	pending: Set<Promise<AgentToolCallOutcome>>;
	count: number;
	signal?: AbortSignal;
	usage?: Usage;
}

export class ToolWork {
	private readonly children = new Map<string, NestedWork>();

	wrap(tool: AgentTool): AgentTool {
		return {
			...tool,
			execute: async (id, ...args) => {
				if (this.children.has(id)) throw new Error(`Tool call ID ${id} is already active`);
				const work: NestedWork = { pending: new Set(), count: 0, signal: args[1] };
				this.children.set(id, work);
				let result: Result;
				try {
					result = await tool.execute(id, ...args);
				} catch (error) {
					if (!(error instanceof ShellToolError)) throw error;
					result = error.result;
				} finally {
					try {
						while (work.pending.size) await Promise.allSettled(work.pending);
					} finally {
						this.children.delete(id);
					}
				}
				if (!work.usage) return result;
				return { ...result, usage: result.usage ? combineUsage(result.usage, work.usage) : work.usage };
			},
		};
	}

	nested(generation: Generation, parent: string, name: string, args: unknown, options: ExecuteToolOptions) {
		const children = this.children.get(parent);
		if (!children) throw new Error("Nested tool calls require an active parent tool call");
		const signal =
			options.signal && children.signal
				? AbortSignal.any([options.signal, children.signal])
				: (options.signal ?? children.signal);
		const result = nestedTool(generation, parent, `${parent}/${++children.count}`, name, args, { ...options, signal });
		children.pending.add(result);
		const release = () => {
			children.pending.delete(result);
		};
		void result.then(({ result: { usage } }) => {
			if (usage) children.usage = children.usage ? combineUsage(children.usage, usage) : usage;
			release();
		}, release);
		return result;
	}
}
