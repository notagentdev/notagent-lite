import type { RuntimeEvent } from "../../core/index.ts";
import {
	type ClaudeHook,
	describeHandler,
	type HookDeclaration,
	type HookLoadDiagnostic,
	UNTRIGGERED_CLAUDE_EVENTS,
} from "../../hooks/index.ts";
import { SessionBusyError } from "../../session/index.ts";
import { type NoticeItem, sanitizeText, type Transcript } from "../../ui/index.ts";

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class Notices {
	private readonly transcript: Transcript;
	private serial = 0;
	private faults: string[] = [];
	private loadDiagnostics = new Set<string>();

	constructor(transcript: Transcript) {
		this.transcript = transcript;
	}

	reset(): void {
		this.faults = [];
		this.loadDiagnostics.clear();
	}

	show(text: string, level: NoticeItem["level"] = "status"): void {
		this.transcript.upsert({
			kind: "notice",
			id: `notice:${++this.serial}`,
			revision: 0,
			text: sanitizeText(text),
			level,
		});
	}

	error(error: unknown, options?: { restoredDraft: boolean }): void {
		const suffix = options?.restoredDraft ? " (text back in editor)" : "";
		if (error instanceof SessionBusyError)
			this.show(`Session is open in another process: ${error.path}${suffix}`, "warning");
		else this.show(errorText(error) + suffix, "error");
	}

	noModel(): void {
		this.show("No model selected. Use /model to select a model or /login to configure credentials.", "warning");
	}

	hookDeclaration(diagnostic: HookLoadDiagnostic): void {
		const text = this.recordHookDeclaration(diagnostic);
		if (text) this.show(text, "warning");
	}

	recordHookDeclaration(diagnostic: HookLoadDiagnostic): string | undefined {
		const prefix = `Hook declaration in ${diagnostic.source}: `;
		const text = diagnostic.message.startsWith(prefix) ? diagnostic.message : prefix + diagnostic.message;
		if (this.loadDiagnostics.has(text)) return;
		this.loadDiagnostics.add(text);
		return text;
	}

	hooks(declarations: readonly HookDeclaration[] | undefined, claude: readonly ClaudeHook[] = []): void {
		const lines = [
			...(declarations ?? []).map(
				({ event, source, command, matcher, timeout_ms }) =>
					`${event} · ${source} · ${command}${matcher ? ` · ${matcher}` : ""} · ${timeout_ms}ms`,
			),
			...claude.map((hook) => {
				const { event, matcher, handler, origin } = hook;
				const details = [event, origin.source, handler.type, describeHandler(hook), matcher, handler.if];
				if (UNTRIGGERED_CLAUDE_EVENTS.has(event)) details.push("this event does not occur here");
				return details.filter(Boolean).join(" · ");
			}),
		];
		if (lines.length) this.show(lines.join("\n"));
		else if (!declarations) this.show("The runtime did not provide its loaded hook declarations.");
		else this.show("No hook declarations loaded.");
		if (this.loadDiagnostics.size) this.show([...this.loadDiagnostics].join("\n"), "warning");
		if (this.faults.length) this.show(this.faults.join("\n"), "warning");
	}

	event(event: RuntimeEvent): void {
		switch (event.type) {
			case "billing_changed":
				if (event.warning) this.show(event.warning, "warning");
				break;
			case "hook_diagnostic": {
				const { diagnostic } = event;
				const text = diagnostic.message.startsWith(`${diagnostic.event} hook`)
					? diagnostic.message
					: `${diagnostic.event} hook: ${diagnostic.message} (${diagnostic.command})`;
				this.faults.push(text);
				if (this.faults.length > 20) this.faults.shift();
				this.show(text, "warning");
				break;
			}
			case "hook_message":
				if (event.level === "warning") {
					this.faults.push(event.message);
					if (this.faults.length > 20) this.faults.shift();
				}
				this.show(
					event.label ? `${event.label} says: ${event.message}` : event.message,
					event.level === "warning" ? "warning" : "status",
				);
				break;
			case "hook_load_diagnostic":
				this.hookDeclaration(event.diagnostic);
				break;
			case "resource_diagnostic":
				this.show(
					`${event.diagnostic.path}: ${event.diagnostic.message}`,
					event.diagnostic.type === "error" ? "error" : "warning",
				);
				break;
			case "extension_error":
				this.show(`${event.error.extensionPath}: ${event.error.error}`, "error");
				break;
			case "observer_error":
				this.error(event.error);
				break;
			case "session_recovered":
				this.show(
					`Repaired a torn session journal tail at line ${event.recovery.line} (${event.recovery.bytesRemoved} bytes removed).` +
						(event.recovery.backupPath ? ` Original saved to ${event.recovery.backupPath}` : ""),
					"warning",
				);
				break;
			case "auto_retry_end":
				if (!event.success && event.finalError) {
					const text =
						event.finalError === "Retry cancelled"
							? event.finalError
							: `Retry failed after ${event.attempt} attempts: ${event.finalError}`;
					this.show(text, "error");
				}
				break;
			case "compaction_end":
				if (event.errorMessage && event.reason !== "manual") this.show(event.errorMessage, "failure");
				break;
		}
	}
}
