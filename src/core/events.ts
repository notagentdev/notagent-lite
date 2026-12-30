import type { InputQueueUpdate } from "../agent/index.ts";
import type { ExtensionError } from "../extensions/index.ts";
import type { HookLoadDiagnostic, HookRunDiagnostic } from "../hooks/index.ts";
import type { ResourceDiagnostic } from "../resources/index.ts";
import type { SessionTailRecovery } from "../session/index.ts";
import type { AgentSessionEvent } from "./types.ts";

export type RuntimeEvent =
	| Exclude<AgentSessionEvent, { type: "message_end" }>
	| (Extract<AgentSessionEvent, { type: "message_end" }> & { readonly uncommitted?: true })
	| { type: "tool_execution_args"; toolCallId: string; toolName: string; args: unknown }
	| { type: "resource_diagnostic"; diagnostic: ResourceDiagnostic }
	| { type: "hook_load_diagnostic"; diagnostic: HookLoadDiagnostic }
	| { type: "extension_error"; error: ExtensionError }
	| { type: "hook_diagnostic"; diagnostic: HookRunDiagnostic }
	| { type: "hook_message"; level: "info" | "warning"; message: string; label?: string }
	| { type: "hook_status"; message: string | undefined }
	| { type: "terminal_sequence"; sequence: string }
	| { type: "observer_error"; error: unknown }
	| { type: "queue_changed"; change: InputQueueUpdate }
	| { type: "background_tasks_changed" }
	| { type: "billing_changed"; warning?: string }
	| { type: "session_recovered"; recovery: SessionTailRecovery };

export class SessionEvents {
	private readonly listeners = new Set<(event: RuntimeEvent) => unknown>();

	subscribe(listener: (event: RuntimeEvent) => unknown): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	emit(event: RuntimeEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				const result = listener(event);
				if (result) void Promise.resolve(result).catch((error: unknown) => this.report(error, event));
			} catch (error) {
				this.report(error, event);
			}
		}
	}

	private report(error: unknown, event: RuntimeEvent): void {
		if (event.type === "observer_error") console.error("Session error observer failed", error);
		else this.emit({ type: "observer_error", error });
	}
}
