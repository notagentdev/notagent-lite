import { isObject } from "./load.ts";
import { truncateText } from "./output.ts";
import type { HookInvocation } from "./types.ts";

const TOOL_OUTPUT_LIMIT = 2_000;

export interface HookIdentity {
	cwd: string;
	sessionId?: string;
	transcriptPath?: string;
}

function eventFields(input: HookInvocation) {
	switch (input.event) {
		case "PreToolUse":
		case "PostToolUse":
		case "PostToolUseFailure": {
			const tool = {
				tool_call_id: input.tool_call_id,
				tool_name: input.tool_name,
				tool_input: isObject(input.tool_input) ? input.tool_input : {},
			};
			if (input.event === "PreToolUse") return tool;
			const text = input.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			return {
				...tool,
				tool_response: {
					output: truncateText(text, TOOL_OUTPUT_LIMIT),
					success: input.event === "PostToolUse",
					...(text.length > TOOL_OUTPUT_LIMIT ? { truncated: true } : {}),
				},
			};
		}
		case "SessionStart":
			return { source: input.source };
		case "SessionEnd":
			return { reason: input.reason };
		case "TurnStarted":
			return { turn_number: input.turn_number };
		case "UserPromptSubmit":
			return { prompt: input.prompt };
		case "UserPromptQueued":
			return {
				prompt: input.prompt,
				queue: input.queue,
				image_count: input.image_count,
				queue_length: input.queue_length,
			};
		case "Stop":
		case "StopFailure":
		case "Interrupt":
			return { stop_hook_active: false };
		case "PreCompact":
		case "PostCompact":
			return {
				trigger: input.reason === "manual" ? "manual" : "auto",
				reason: input.reason,
				...(input.event === "PreCompact" ? { custom_instructions: input.custom_instructions ?? "" } : {}),
			};
		case "Notification":
			return { notification_type: input.notification_type, message: input.message };
	}
}

export function hookStdin(identity: HookIdentity, invocation: HookInvocation): string {
	return `${JSON.stringify({
		session_id: identity.sessionId ?? "",
		cwd: identity.cwd,
		hook_event_name: invocation.event,
		transcript_path: identity.transcriptPath,
		...eventFields(invocation),
	})}\n`;
}
