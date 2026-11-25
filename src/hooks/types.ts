import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export interface HookEventFields {
	PreToolUse: ToolFields;
	PostToolUse: ToolFields & { content: readonly ToolResultPart[] };
	PostToolUseFailure: ToolFields & { content: readonly ToolResultPart[] };
	UserPromptSubmit: { prompt: string };
	UserPromptQueued: { prompt: string; queue: "steer" | "follow_up"; image_count: number; queue_length: number };
	TurnStarted: { turn_number: number };
	Stop: Record<never, never>;
	StopFailure: Record<never, never>;
	Interrupt: Record<never, never>;
	SessionStart: { source: string };
	SessionEnd: { reason: string };
	PreCompact: { reason: CompactionReason; custom_instructions?: string };
	PostCompact: { reason: CompactionReason };
	Notification: { notification_type: "idle_prompt"; message: string };
}

interface ToolFields {
	tool_call_id: string;
	tool_name: string;
	tool_input: unknown;
}

type ToolResultPart = TextContent | ImageContent;
type CompactionReason = "manual" | "threshold" | "overflow";

export type HookEvent = keyof HookEventFields;
export type HookInvocation<E extends HookEvent = HookEvent> = {
	[K in E]: Readonly<{ event: K } & HookEventFields[K]>;
}[E];

export interface HookDeclaration {
	readonly event: HookEvent;
	readonly command: string;
	readonly matcher?: string;
	readonly timeout_ms: number;
	readonly source: string;
}

export interface HookLoadDiagnostic {
	readonly level: "warning";
	readonly source: string;
	readonly message: string;
}

export interface HookRunDiagnostic extends HookLoadDiagnostic {
	readonly kind: "fault" | "ignored-decision" | "pipe-cleanup";
	readonly event: HookEvent;
	readonly command: string;
}

type Allow = { decision: "allow"; reason?: string };
type Abstain = { decision: "abstain" };
type Deny = { decision: "deny"; reason: string };
type Ask = { decision: "ask"; reason?: string };

interface Completed {
	status: "completed";
	diagnostics: readonly HookRunDiagnostic[];
}

interface Cancelled {
	status: "cancelled";
	diagnostics: readonly HookRunDiagnostic[];
}

export type HookDispatchResult<E extends HookEvent = HookEvent> =
	| Cancelled
	| (E extends "PreToolUse"
			? Completed & (Allow | Abstain | Deny | Ask)
			: E extends "UserPromptSubmit"
				? Completed & (((Allow | Abstain) & { context?: string }) | Deny)
				: Completed);
