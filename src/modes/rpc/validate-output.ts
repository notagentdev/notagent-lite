import { type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { deliveryModeSchema, type RpcCommandType, type RpcOutput, thinkingLevelSchema } from "./protocol.ts";

const string = Type.String();
const number = Type.Number();
const boolean = Type.Boolean();
const optionalString = Type.Optional(string);
const optionalNumber = Type.Optional(number);
const strings = Type.Array(string);
const nullable = (schema: TSchema) => Type.Union([schema, Type.Null()]);
const object = Type.Object;
const literals = (...values: string[]) => Type.Union(values.map((value) => Type.Literal(value)));
const tokenFields = { input: number, output: number, cacheRead: number, cacheWrite: number };
const costFields = { ...tokenFields, total: number };
const usage = object({ ...tokenFields, totalTokens: number, cost: object(costFields) });
const model = object({
	id: string,
	name: string,
	api: string,
	provider: string,
	baseUrl: string,
	input: Type.Array(literals("text", "image")),
	cost: object(tokenFields),
	reasoning: boolean,
	contextWindow: number,
	maxTokens: number,
	type: Type.Optional(Type.Literal("chat")),
});
const text = object({ type: Type.Literal("text"), text: string });
const image = object({ type: Type.Literal("image"), mimeType: string, data: string });
const toolCall = object({
	type: Type.Literal("toolCall"),
	id: string,
	name: string,
	arguments: Type.Record(string, Type.Unknown()),
});
const userBlocks = Type.Array(Type.Union([text, image]));
const assistantBlocks = Type.Array(
	Type.Union([text, toolCall, object({ type: Type.Literal("thinking"), thinking: string })]),
);
const assistant = object({
	role: Type.Literal("assistant"),
	timestamp: number,
	content: assistantBlocks,
	api: string,
	provider: string,
	model: string,
	usage,
	stopReason: literals("pending", "stop", "length", "toolUse", "error", "aborted", "deferred"),
	errorMessage: optionalString,
});
const toolResult = object({
	role: Type.Literal("toolResult"),
	timestamp: number,
	content: userBlocks,
	toolCallId: string,
	toolName: string,
	isError: boolean,
});
const userContent = Type.Union([string, userBlocks]);
const message = Type.Union([
	object({ role: Type.Literal("user"), timestamp: number, content: userContent }),
	object({
		role: Type.Literal("system"),
		content: Type.Union([string, Type.Array(text)]),
		timestamp: number,
		sections: Type.Optional(Type.Record(string, nullable(string))),
		toolsAdded: Type.Optional(Type.Array(object({ name: string, description: string, parameters: Type.Object({}) }))),
		toolsRemoved: Type.Optional(Type.Array(object({ name: string }))),
	}),
	assistant,
	toolResult,
	object({
		role: Type.Literal("custom"),
		timestamp: number,
		content: userContent,
		customType: string,
		display: boolean,
	}),
	object({ role: Type.Literal("branchSummary"), timestamp: number, summary: string, fromId: string }),
	object({ role: Type.Literal("compactionSummary"), timestamp: number, summary: string, tokensBefore: number }),
	object({
		role: Type.Literal("bashExecution"),
		timestamp: number,
		command: string,
		output: string,
		cancelled: boolean,
		truncated: boolean,
	}),
	// Extensions can add their own message roles to AgentMessage.
	object({
		role: Type.Refine(
			string,
			(role) =>
				![
					"user",
					"system",
					"assistant",
					"toolResult",
					"custom",
					"branchSummary",
					"compactionSummary",
					"bashExecution",
				].includes(role),
		),
	}),
]);
const entryFields = { id: string, parentId: nullable(string), timestamp: string };
const entry = (type: string, fields: Record<string, TSchema>) =>
	object({ ...entryFields, ...fields, type: Type.Literal(type) });
const sessionEntry = Type.Union([
	entry("message", { message }),
	entry("thinking_level_change", { thinkingLevel: string }),
	entry("model_change", { modelId: string, provider: string }),
	entry("usage", { kind: string, model: string, provider: string, usage }),
	entry("compaction", { firstKeptEntryId: string, summary: string, tokensBefore: number }),
	entry("branch_summary", { fromId: string, summary: string }),
	entry("custom", { customType: string }),
	entry("context_edit", {
		targetId: string,
		replacement: nullable(
			object({
				content: Type.Union([string, userBlocks, assistantBlocks]),
			}),
		),
	}),
	entry("label", { targetId: string, label: optionalString }),
	entry("session_info", { name: optionalString }),
	entry("custom_message", { customType: string, content: userContent, display: boolean }),
]);
const compaction = object({
	summary: string,
	firstKeptEntryId: string,
	tokensBefore: number,
	usage: Type.Optional(usage),
});
const queueFields = { steering: strings, followUp: strings };
const cancelled = { cancelled: boolean };
const queued = object({ disposition: literals("handled", "queued") });
const leafId = nullable(string);
const treeNode = object({
	entry: sessionEntry,
	children: Type.Array(Type.Unknown()),
	label: optionalString,
	labelTimestamp: optionalString,
});

const results = {
	prompt: object({ disposition: literals("handled", "queued", "started") }),
	steer: queued,
	follow_up: queued,
	abort: Type.Undefined(),
	clear_queue: object(queueFields),
	new_session: object(cancelled),
	get_state: object({
		model: Type.Optional(model),
		thinkingLevel: thinkingLevelSchema,
		isStreaming: boolean,
		isCompacting: boolean,
		steeringMode: deliveryModeSchema,
		followUpMode: deliveryModeSchema,
		sessionFile: optionalString,
		sessionId: string,
		sessionName: optionalString,
		autoCompactionEnabled: boolean,
		messageCount: number,
		pendingMessageCount: number,
	}),
	set_model: model,
	cycle_model: nullable(object({ model, thinkingLevel: thinkingLevelSchema, isScoped: boolean })),
	get_available_models: object({ models: Type.Array(model) }),
	set_thinking_level: Type.Undefined(),
	cycle_thinking_level: nullable(object({ level: thinkingLevelSchema })),
	get_available_thinking_levels: object({ levels: Type.Array(thinkingLevelSchema) }),
	set_steering_mode: Type.Undefined(),
	set_follow_up_mode: Type.Undefined(),
	compact: compaction,
	set_auto_compaction: Type.Undefined(),
	set_auto_retry: Type.Undefined(),
	abort_retry: Type.Undefined(),
	bash: object({
		output: string,
		...cancelled,
		truncated: boolean,
		exitCode: optionalNumber,
		fullOutputPath: optionalString,
		fullOutputError: optionalString,
	}),
	abort_bash: Type.Undefined(),
	get_session_stats: object({
		sessionFile: optionalString,
		sessionId: string,
		userMessages: number,
		assistantMessages: number,
		toolCalls: number,
		toolResults: number,
		totalMessages: number,
		tokens: object(costFields),
		cost: number,
		contextUsage: Type.Optional(object({ tokens: nullable(number), contextWindow: number, percent: nullable(number) })),
	}),
	export_html: object({ path: string }),
	switch_session: object(cancelled),
	fork: object({ ...cancelled, text: string }),
	clone: object(cancelled),
	get_fork_messages: object({ messages: Type.Array(object({ entryId: string, text: string })) }),
	get_entries: object({ entries: Type.Array(sessionEntry), leafId, nextSince: optionalString }),
	get_tree: object({ tree: Type.Array(Type.Unknown()), leafId }),
	get_last_assistant_text: object({ text: nullable(string) }),
	set_session_name: Type.Undefined(),
	get_messages: object({ messages: Type.Array(message), nextOffset: optionalNumber }),
	get_commands: object({
		commands: Type.Array(
			object({
				name: string,
				description: optionalString,
				source: literals("extension", "prompt", "skill"),
				sourceInfo: object({
					path: string,
					source: string,
					scope: literals("user", "project", "temporary"),
					origin: literals("package", "top-level"),
				}),
			}),
		),
	}),
} satisfies Record<RpcCommandType, TSchema>;

const delta = (type: string, fields: Record<string, TSchema> = {}) => object({ type: Type.Literal(type), ...fields });
const indexed = { contentIndex: Type.Integer({ minimum: 0 }) };
const fragment = { ...indexed, delta: string };
const blockEnd = { ...indexed, content: string };
const tool = { toolCallId: string, toolName: string, parentToolCallId: optionalString };
const reason = literals("manual", "threshold", "overflow");
const events = {
	agent_start: object({}),
	agent_end: object({ messages: Type.Array(message), willRetry: boolean }),
	agent_settled: object({ aborted: boolean }),
	turn_start: object({}),
	turn_end: object({ message, toolResults: Type.Array(toolResult) }),
	message_start: object({ message }),
	message_end: object({ message, uncommitted: Type.Optional(Type.Literal(true)) }),
	message_update: object({
		usage,
		assistantMessageEvent: Type.Union([
			delta("start"),
			delta("text_start", indexed),
			delta("text_delta", fragment),
			delta("text_end", blockEnd),
			delta("thinking_start", indexed),
			delta("thinking_delta", fragment),
			delta("thinking_end", blockEnd),
			delta("toolcall_start", { ...indexed, id: string, toolName: string }),
			delta("toolcall_delta", fragment),
			delta("toolcall_end", { ...indexed, toolCall }),
			delta("done", { reason: literals("stop", "length", "toolUse", "deferred"), message: assistant }),
			delta("error", { reason: literals("aborted", "error"), error: assistant }),
		]),
	}),
	tool_execution_start: object(tool),
	tool_execution_update: object(tool),
	tool_execution_end: object({ ...tool, isError: boolean, durationMs: optionalNumber }),
	queue_update: object(queueFields),
	compaction_start: object({ reason }),
	compaction_end: object({
		reason,
		result: Type.Optional(compaction),
		aborted: boolean,
		willRetry: boolean,
		errorMessage: optionalString,
	}),
	entry_appended: object({ entry: sessionEntry }),
	session_info_changed: object({ name: optionalString }),
	thinking_level_changed: object({ level: thinkingLevelSchema }),
	auto_retry_start: object({ attempt: number, maxAttempts: number, delayMs: number, errorMessage: string }),
	auto_retry_end: object({ success: boolean, attempt: number, finalError: optionalString }),
	summarization_retry_scheduled: object({
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	}),
	summarization_retry_attempt_start: Type.Union([
		object({ source: Type.Literal("branchSummary") }),
		object({ source: Type.Literal("compaction"), reason }),
	]),
	summarization_retry_finished: object({}),
	bash_execution_update: object({ id: optionalString, delta: string }),
	extension_error: object({ extensionPath: string, event: string, error: string }),
} satisfies Record<Exclude<RpcOutput["type"], "response" | "extension_ui_request">, TSchema>;

type UiMethod = Extract<RpcOutput, { type: "extension_ui_request" }>["method"];
const dialog = { id: string, title: string, timeout: optionalNumber };
const ui = {
	select: object({ ...dialog, options: strings }),
	confirm: object({ ...dialog, message: string }),
	input: object({ ...dialog, placeholder: optionalString }),
	editor: object({ ...dialog, prefill: optionalString }),
	notify: object({ id: string, message: string, notifyType: Type.Optional(literals("info", "warning", "error")) }),
	setStatus: object({ id: string, statusKey: string, statusText: optionalString }),
	setWidget: object({
		id: string,
		widgetKey: string,
		widgetLines: Type.Optional(strings),
		widgetPlacement: Type.Optional(literals("aboveEditor", "belowEditor")),
	}),
	setTitle: object({ id: string, title: string }),
	set_editor_text: object({ id: string, text: string }),
} satisfies Record<UiMethod, TSchema>;

function schemaFor(schemas: Record<string, TSchema>, name: string): TSchema | undefined {
	return Object.hasOwn(schemas, name) ? schemas[name] : undefined;
}

function checkTree(nodes: unknown[]): boolean {
	const pending = [nodes];
	while (pending.length) {
		const list = pending.pop();
		if (!list) break;
		for (const node of list) {
			if (!Check(treeNode, node)) return false;
			pending.push(node.children);
		}
	}
	return true;
}

const envelope = object({
	command: string,
	id: optionalString,
	success: boolean,
	error: optionalString,
	data: Type.Optional(Type.Unknown()),
});

export function parseOutput(line: string): RpcOutput {
	const value: unknown = JSON.parse(line);
	if (typeof value !== "object" || value === null || !("type" in value) || typeof value.type !== "string")
		throw new Error("Invalid RPC output record");

	if (value.type === "response") {
		if (!Check(envelope, value)) throw new Error("Invalid RPC response");
		if (value.success) {
			const schema = schemaFor(results, value.command);
			if (
				!schema ||
				!Check(schema, value.data) ||
				(value.command === "get_tree" && Check(results.get_tree, value.data) && !checkTree(value.data.tree))
			)
				throw new Error(`Invalid RPC success data for ${value.command}`);
		} else if (value.error === undefined) throw new Error("Invalid RPC error response");
	} else {
		const method = "method" in value && typeof value.method === "string" ? value.method : "";
		const schema = value.type === "extension_ui_request" ? schemaFor(ui, method) : schemaFor(events, value.type);
		if (!schema || !Check(schema, value)) throw new Error(`Invalid RPC output event: ${value.type}`);
	}
	// All public discriminators and their payloads have been checked above.
	return value as RpcOutput;
}
