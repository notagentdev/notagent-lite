import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import type { AgentTool, AgentToolCall, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import {
	type JsonObject,
	type NestedToolCallRecord,
	type NestedToolCalls,
	type Usage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import type { AfterToolContext, ExecutableTool, RunHost } from "../agent/index.ts";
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

/** Policies change the arguments in place, because the caller runs the tool with the same object. */
function replaceArguments(args: unknown, next: unknown): void {
	if (typeof args !== "object" || args === null || typeof next !== "object" || next === null) return;
	for (const name of Object.keys(args)) if (!Object.hasOwn(next, name)) Reflect.deleteProperty(args, name);
	Object.assign(args, next);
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
	replaceArguments(args, event.input);
	signal.throwIfAborted();
	const claude = await generation.claude.preToolUse(toolCall, args, signal);
	if (claude?.deny !== undefined) return { block: true, reason: claude.deny };
	replaceArguments(args, claude?.args);
	const verdict = await generation.hook({ event: "PreToolUse", ...hookFields(toolCall, args) }, signal);
	if (verdict?.status === "completed" && verdict.decision === "deny")
		return { block: true, reason: verdict.reason, terminate: true };
	const asked =
		verdict?.status === "completed" && verdict.decision === "ask"
			? (verdict.reason ?? `Approval needed: ${toolCall.name}`)
			: undefined;
	const reason = [claude?.ask, asked].filter(Boolean).join("\n");
	if (reason) {
		const answer = await generation.claude.requestPermission(toolCall, args, reason, signal);
		if (answer.deny !== undefined) return { block: true, reason: answer.deny, terminate: answer.terminate };
		replaceArguments(args, answer.args);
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
	durationMs?: number,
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
	const current = { ...result, ...changed, content: changed?.content ?? result.content };
	const replaced = await generation.claude.postToolUse(toolCall, args, current, durationMs, signal);
	return replaced ? { ...changed, ...replaced } : changed;
}

function failure(error: unknown): Result {
	return { content: [{ type: "text", text: errorText(error) }], details: {}, isError: true };
}

async function nestedTool(
	generation: Generation,
	parent: string,
	toolCall: AgentToolCall,
	args: unknown,
	tool: AgentTool | undefined,
	signal: AbortSignal,
	options: ExecuteToolOptions,
	run: (execute: () => Promise<Result>) => Promise<Result>,
): Promise<AgentToolCallOutcome> {
	const { id: toolCallId, name } = toolCall;
	const identity = { toolCallId, toolName: name, parentToolCallId: parent };
	const report = (error: unknown) => generation.events.emit({ type: "observer_error", error });
	generation.notify({ type: "tool_execution_start", ...identity, args });
	let result: Result;
	let durationMs: number | undefined;
	try {
		signal.throwIfAborted();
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
				result = await run(() =>
					tool.execute(toolCallId, input, signal, (partialResult) => {
						if (!updating || signal.aborted) return;
						generation.notify({ type: "tool_execution_update", ...identity, args, partialResult });
						try {
							void Promise.resolve(options.onUpdate?.(partialResult)).catch(report);
						} catch (error) {
							report(error);
						}
					}),
				);
				result ??= failure("Tool did not return a result");
			} catch (error) {
				result = error instanceof ShellToolError ? error.result : failure(error);
			} finally {
				updating = false;
				durationMs = Math.round(performance.now() - started);
			}
			if (!signal.aborted) {
				const changed = await afterTool(generation, toolCall, input, result, signal, parent, durationMs);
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
		afterToolCall: ({ toolCall, args, result, isError, durationMs }: AfterToolContext, signal) =>
			afterTool(generation, toolCall, args, { ...result, isError }, signal, undefined, durationMs),
	};
}

const MAX_NESTED_CALLS = 256;
const MAX_ARGUMENT_BYTES_PER_CALL = 8 * 1024;
const MAX_ARGUMENT_BYTES_TOTAL = 32 * 1024;
const MAX_ERROR_CHARS = 500;

function jsonArguments(args: AgentToolCall["arguments"]): string | undefined {
	try {
		return JSON.stringify(args);
	} catch {
		// A programmatic call can supply values the journal cannot encode.
		return undefined;
	}
}

class NestedCallRecorder {
	private readonly calls: NestedToolCallRecord[] = [];
	private complete = true;
	private argumentBytes = 0;
	usage?: Usage;

	start({ id, name, arguments: args }: AgentToolCall): NestedToolCallRecord | undefined {
		if (this.calls.length >= MAX_NESTED_CALLS) {
			this.complete = false;
			return undefined;
		}
		const record: NestedToolCallRecord = { id, name, status: "unfinished" };
		const json = jsonArguments(args);
		if (!json?.startsWith("{")) {
			this.complete = false;
		} else {
			const bytes = Buffer.byteLength(json);
			if (bytes > MAX_ARGUMENT_BYTES_PER_CALL || this.argumentBytes + bytes > MAX_ARGUMENT_BYTES_TOTAL) {
				record.argumentsBytes = bytes;
				this.complete = false;
			} else {
				record.arguments = JSON.parse(json) as JsonObject;
				this.argumentBytes += bytes;
			}
		}
		this.calls.push(record);
		return record;
	}

	finish(record: NestedToolCallRecord | undefined, { isError, result }: AgentToolCallOutcome, started: number): void {
		if (result.usage) this.usage = this.usage ? combineUsage(this.usage, result.usage) : result.usage;
		if (!record) return;
		record.status = isError ? "error" : "ok";
		record.durationMs = Math.round(performance.now() - started);
		if (!isError) return;
		let text = "";
		for (const block of result.content) {
			if (block.type !== "text") continue;
			if (text) text += "\n";
			text += block.text.slice(0, MAX_ERROR_CHARS - text.length);
			if (text.length >= MAX_ERROR_CHARS) break;
		}
		if (text) record.error = text;
	}

	get hasCalls(): boolean {
		return this.calls.length > 0;
	}

	snapshot(): NestedToolCalls | undefined {
		if (!this.hasCalls) return undefined;
		return { calls: this.calls, complete: this.complete && this.calls.every((call) => call.status !== "unfinished") };
	}
}

interface NestedWork {
	pending: Set<Promise<AgentToolCallOutcome>>;
	count: number;
	signal?: AbortSignal;
	recorder: NestedCallRecorder;
	sequential: boolean;
	holdsQueue: boolean;
}

export class ToolWork {
	private readonly children = new Map<string, NestedWork>();
	private queueTail = Promise.resolve();

	private async withScope(
		id: string,
		scope: Pick<NestedWork, "signal" | "recorder" | "sequential" | "holdsQueue">,
		run: () => Promise<Result>,
	): Promise<Result> {
		if (this.children.has(id)) throw new Error(`Tool call ID ${id} is already active`);
		const work: NestedWork = { ...scope, pending: new Set(), count: 0 };
		this.children.set(id, work);
		try {
			return await run();
		} finally {
			try {
				while (work.pending.size) await Promise.allSettled(work.pending);
			} finally {
				this.children.delete(id);
			}
		}
	}

	wrap(tool: AgentTool): ExecutableTool {
		const executeForRun: NonNullable<ExecutableTool["executeForRun"]> = async (mode, id, args, signal, update) => {
			const recorder = new NestedCallRecorder();
			let result: Result;
			try {
				result = await this.withScope(
					id,
					{ signal, recorder, sequential: mode === "sequential", holdsQueue: false },
					() => tool.execute(id, args, signal, update),
				);
			} catch (error) {
				if (error instanceof ShellToolError) result = error.result;
				else {
					if (!recorder.hasCalls) throw error;
					result = { ...failure(error), details: signal?.aborted ? { aborted: true } : {} };
				}
			}
			const nestedCalls = recorder.snapshot();
			if (!nestedCalls) return result;
			result ??= failure("Tool did not return a result");
			const usage =
				recorder.usage && result.usage ? combineUsage(result.usage, recorder.usage) : (result.usage ?? recorder.usage);
			return { ...result, nestedCalls, usage };
		};
		return { ...tool, execute: (...args) => executeForRun(undefined, ...args), executeForRun };
	}

	private enqueue<T>(run: () => Promise<T>): Promise<T> {
		const result = this.queueTail.then(run);
		this.queueTail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	nested(generation: Generation, parent: string, name: string, args: unknown, options: ExecuteToolOptions) {
		const scope = this.children.get(parent);
		if (!scope) throw new Error("Nested tool calls require an active parent tool call");
		const signals = [options.signal, scope.signal, generation.signal].filter((signal) => signal !== undefined);
		const signal = signals.length <= 1 ? (signals[0] ?? new AbortController().signal) : AbortSignal.any(signals);
		const toolCall: AgentToolCall = {
			type: "toolCall",
			id: `${parent}/${++scope.count}`,
			name,
			arguments: inputObject(args) as AgentToolCall["arguments"],
		};
		const started = performance.now();
		const record = scope.recorder.start(toolCall);
		const tool = generation.catalog.getCallable(name);
		const exclusive = !scope.holdsQueue && (scope.sequential || tool?.executionMode === "sequential");
		const run = async () => {
			const outcome = await nestedTool(generation, parent, toolCall, args, tool, signal, options, (execute) =>
				this.withScope(toolCall.id, { ...scope, signal, holdsQueue: scope.holdsQueue || exclusive }, execute),
			);
			scope.recorder.finish(record, outcome, started);
			return outcome;
		};
		const result = exclusive ? this.enqueue(run) : Promise.resolve().then(run);
		scope.pending.add(result);
		const release = () => {
			scope.pending.delete(result);
		};
		void result.then(release, release);
		return result;
	}
}
