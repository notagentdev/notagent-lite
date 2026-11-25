import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import type { CompactionResult } from "../../compaction/index.ts";
import type { SourceInfo } from "../../config/index.ts";
import type { BashResult, SessionStats } from "../../core/index.ts";
import type { SessionEntry, SessionTreeNode } from "../../session/index.ts";
import type { JsonAgentSessionEvent } from "../json.ts";

const pageLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 }));
const pageOffset = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const optionalString = Type.Optional(Type.String());
const image = Type.Object(
	{
		type: Type.Literal("image"),
		data: Type.String({ pattern: "^[A-Za-z0-9+/]*={0,2}(?![\\s\\S])" }),
		mimeType: Type.String(),
	},
	{ additionalProperties: false },
);
const message = { message: Type.String(), images: Type.Optional(Type.Array(image)) };
export const deliveryModeSchema = Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")]);
export const thinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

function command<const Name extends string, const Fields extends Record<string, TSchema>>(type: Name, fields: Fields) {
	return Type.Object({ ...fields, type: Type.Literal(type), id: optionalString }, { additionalProperties: false });
}

const commands = {
	prompt: command("prompt", {
		...message,
		streamingBehavior: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
	}),
	steer: command("steer", message),
	follow_up: command("follow_up", message),
	abort: command("abort", {}),
	clear_queue: command("clear_queue", {}),
	new_session: command("new_session", { parentSession: optionalString }),
	get_state: command("get_state", {}),
	set_model: command("set_model", { provider: Type.String(), modelId: Type.String() }),
	cycle_model: command("cycle_model", {}),
	get_available_models: command("get_available_models", {}),
	set_thinking_level: command("set_thinking_level", { level: thinkingLevelSchema }),
	cycle_thinking_level: command("cycle_thinking_level", {}),
	get_available_thinking_levels: command("get_available_thinking_levels", {}),
	set_steering_mode: command("set_steering_mode", { mode: deliveryModeSchema }),
	set_follow_up_mode: command("set_follow_up_mode", { mode: deliveryModeSchema }),
	compact: command("compact", { customInstructions: optionalString }),
	set_auto_compaction: command("set_auto_compaction", { enabled: Type.Boolean() }),
	set_auto_retry: command("set_auto_retry", { enabled: Type.Boolean() }),
	abort_retry: command("abort_retry", {}),
	bash: command("bash", { command: Type.String(), excludeFromContext: Type.Optional(Type.Boolean()) }),
	abort_bash: command("abort_bash", {}),
	get_session_stats: command("get_session_stats", {}),
	export_html: command("export_html", { outputPath: optionalString }),
	switch_session: command("switch_session", { sessionPath: Type.String() }),
	fork: command("fork", { entryId: Type.String() }),
	clone: command("clone", {}),
	get_fork_messages: command("get_fork_messages", {}),
	get_entries: command("get_entries", { since: optionalString, limit: pageLimit }),
	get_tree: command("get_tree", {}),
	get_last_assistant_text: command("get_last_assistant_text", {}),
	set_session_name: command("set_session_name", { name: Type.String() }),
	get_messages: command("get_messages", { offset: pageOffset, limit: pageLimit }),
	get_commands: command("get_commands", {}),
};
const dialogEnvelope = { type: Type.Literal("extension_ui_response"), id: Type.String() };
const dialogReply = Type.Union([
	Type.Object({ ...dialogEnvelope, value: Type.String() }, { additionalProperties: false }),
	Type.Object({ ...dialogEnvelope, confirmed: Type.Boolean() }, { additionalProperties: false }),
	Type.Object({ ...dialogEnvelope, cancelled: Type.Literal(true) }, { additionalProperties: false }),
]);

export type RpcCommands = { [Name in keyof typeof commands]: Static<(typeof commands)[Name]> };
export type RpcCommand = RpcCommands[keyof RpcCommands];
export type RpcCommandType = RpcCommand["type"];
export type RpcExtensionUIResponse = Static<typeof dialogReply>;

export interface RpcSlashCommand {
	name: string;
	description?: string;
	source: "extension" | "prompt" | "skill";
	sourceInfo: SourceInfo;
}

export interface RpcSessionState {
	model?: Model<string>;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	messageCount: number;
	pendingMessageCount: number;
}

interface Disposition<Kind extends string> {
	disposition: Kind;
}
type QueuedInput = Disposition<"handled" | "queued">;
type Cancelled = { cancelled: boolean };

export interface RpcResults {
	prompt: Disposition<"handled" | "queued" | "started">;
	steer: QueuedInput;
	follow_up: QueuedInput;
	abort: undefined;
	clear_queue: { steering: string[]; followUp: string[] };
	new_session: Cancelled;
	get_state: RpcSessionState;
	set_model: Model<string>;
	cycle_model: { model: Model<string>; thinkingLevel: ThinkingLevel; isScoped: boolean } | null;
	get_available_models: { models: Model<string>[] };
	set_thinking_level: undefined;
	cycle_thinking_level: { level: ThinkingLevel } | null;
	get_available_thinking_levels: { levels: ThinkingLevel[] };
	set_steering_mode: undefined;
	set_follow_up_mode: undefined;
	compact: CompactionResult;
	set_auto_compaction: undefined;
	set_auto_retry: undefined;
	abort_retry: undefined;
	bash: BashResult;
	abort_bash: undefined;
	get_session_stats: SessionStats;
	export_html: { path: string };
	switch_session: Cancelled;
	fork: Cancelled & { text: string };
	clone: Cancelled;
	get_fork_messages: { messages: { entryId: string; text: string }[] };
	get_entries: { entries: SessionEntry[]; leafId: string | null; nextSince?: string };
	get_tree: { tree: SessionTreeNode[]; leafId: string | null };
	get_last_assistant_text: { text: string | null };
	set_session_name: undefined;
	get_messages: { messages: AgentMessage[]; nextOffset?: number };
	get_commands: { commands: RpcSlashCommand[] };
}

export type RpcSuccess = {
	[Name in RpcCommandType]: {
		id?: string;
		type: "response";
		command: Name;
		success: true;
	} & (RpcResults[Name] extends undefined ? { data?: never } : { data: RpcResults[Name] });
}[RpcCommandType];

export interface RpcError {
	id?: string;
	type: "response";
	command: string;
	success: false;
	error: string;
}

export type RpcResponse = RpcSuccess | RpcError;

export type RpcExtensionUIRequest =
	| { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "input"; title: string; placeholder?: string; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| { type: "extension_ui_request"; id: string; method: "setStatus"; statusKey: string; statusText?: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines?: string[];
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string };

export type RpcEvent = JsonAgentSessionEvent;
export type RpcExtensionError = { type: "extension_error"; extensionPath: string; event: string; error: string };
export type RpcOutput = RpcResponse | RpcEvent | RpcExtensionUIRequest | RpcExtensionError;

export function rpcError(command: string, error: string, id?: string): RpcError {
	return { type: "response", command, success: false, error, ...(id === undefined ? {} : { id }) };
}

function isCommand(type: string): type is RpcCommandType {
	return Object.hasOwn(commands, type);
}

export function parseRpcFrame(line: string): RpcCommand | RpcExtensionUIResponse | RpcError {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch (error) {
		return rpcError(
			"parse",
			`Failed to parse command: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`,
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return rpcError("parse", "Command must be an object");
	}
	const id = "id" in value && typeof value.id === "string" ? value.id : undefined;
	if (!("type" in value) || typeof value.type !== "string") {
		return rpcError("parse", "Command type must be a string", id);
	}
	const type = value.type;
	if (type === "extension_ui_response") {
		return Check(dialogReply, value) ? value : rpcError(type, "Invalid extension UI response", id);
	}
	if (!isCommand(type)) return rpcError(type, `Unknown command: ${type}`, id);
	if (!Check(commands[type], value)) return rpcError(type, `Invalid fields for command: ${type}`, id);
	if (
		"images" in value &&
		value.images?.some(({ data }) => data.length % 4 === 1 || (data.endsWith("=") && data.length % 4 !== 0))
	) {
		return rpcError(type, `Invalid base64 image data for command: ${type}`, id);
	}
	return value;
}
