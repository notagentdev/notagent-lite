import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import type { SessionEntry } from "../../session/index.ts";
import type {
	AssistantItem,
	ExploreEntry,
	ExploreItem,
	FooterPrompt,
	FooterUsage,
	ToolItem,
	Transcript,
	TranscriptItem,
} from "../../ui/index.ts";

type ToolEvent = Extract<
	RuntimeEvent,
	{ type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }
>;

export function messageText(content: Extract<AgentMessage, { role: "user" }>["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function exploreName(name: string): name is ExploreEntry["toolName"] {
	return name === "read" || name === "grep" || name === "find" || name === "ls";
}

function toolArgs(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
}

export class TranscriptFeed {
	private readonly view: Transcript;
	private readonly runtime: SessionRuntime;
	private readonly tools = new Map<string, ToolItem>();
	private readonly groups = new Map<string, ExploreItem>();
	private openGroup?: ExploreItem;
	private assistant?: AssistantItem;
	private assistantVisible = false;
	private revision = 0;
	private serial = 0;
	private replaying = false;
	private totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	latestPrompt?: FooterPrompt;
	contextTokens?: number;
	lastAnswer = "";

	constructor(view: Transcript, runtime: SessionRuntime) {
		this.view = view;
		this.runtime = runtime;
	}

	get usage(): FooterUsage {
		return this.totals;
	}

	id(prefix: string): string {
		return `${prefix}:${++this.serial}`;
	}

	upsert(item: TranscriptItem): void {
		this.view.upsert({ ...item, revision: ++this.revision });
	}

	replay(): void {
		this.view.clear();
		this.tools.clear();
		this.groups.clear();
		this.openGroup = undefined;
		this.assistant = undefined;
		this.assistantVisible = false;
		this.latestPrompt = undefined;
		this.contextTokens = undefined;
		this.lastAnswer = "";
		this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		const session = this.runtime.sessionManager;
		this.replaying = true;
		try {
			for (const entry of session.getBranch()) this.entry(entry);
			this.closeGroup();
			for (const entry of session.getEntries()) this.charge(entry);
		} finally {
			this.replaying = false;
		}
	}

	event(event: RuntimeEvent): void {
		switch (event.type) {
			case "message_start":
			case "message_update":
				if (event.message.role === "assistant") {
					this.renderAssistant(event.message, true);
					for (const part of event.message.content) {
						if (part.type === "toolCall") this.call(part.id, part.name, part.arguments, false);
					}
				}
				break;
			case "message_end":
				if (event.uncommitted) {
					if (event.message.role === "assistant") this.renderAssistant(event.message, false);
				} else {
					this.message(event.message, this.id("message"));
					this.chargeMessage(event.message);
				}
				break;
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end":
				this.toolEvent(event);
				break;
			case "entry_appended":
				this.entry(event.entry);
				this.charge(event.entry);
				break;
			case "agent_settled":
				this.closeGroup();
				this.tools.clear();
				this.groups.clear();
				if (this.assistant) {
					this.upsert({ ...this.assistant, streaming: false });
					this.assistant = undefined;
					this.assistantVisible = false;
				}
				break;
		}
	}

	entry(entry: SessionEntry): void {
		if (entry.type === "message") this.message(entry.message, `entry:${entry.id}`);
		if (entry.type === "custom_message")
			this.message(
				{
					role: "custom",
					customType: entry.customType,
					display: entry.display,
					content: entry.content,
					details: entry.details,
					timestamp: Date.parse(entry.timestamp),
				},
				`entry:${entry.id}`,
			);
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			this.closeGroup();
			this.contextTokens = undefined;
			this.upsert(
				entry.type === "compaction"
					? {
							kind: "compaction",
							id: `entry:${entry.id}`,
							revision: 0,
							summary: entry.summary,
							tokensBefore: entry.tokensBefore,
						}
					: { kind: "branchSummary", id: `entry:${entry.id}`, revision: 0, summary: entry.summary },
			);
		}
	}

	private charge(entry: SessionEntry): void {
		if (entry.type === "message") this.chargeMessage(entry.message);
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary")
			this.addUsage(entry.usage);
	}

	private chargeMessage(message: AgentMessage): void {
		if (message.role === "assistant" || message.role === "toolResult") this.addUsage(message.usage);
	}

	private addUsage(usage: Usage | undefined): void {
		if (!usage) return;
		this.totals.input += usage.input;
		this.totals.output += usage.output;
		this.totals.cacheRead += usage.cacheRead;
		this.totals.cacheWrite += usage.cacheWrite;
		this.totals.cost += usage.cost.total;
	}

	private message(message: AgentMessage, id: string): void {
		switch (message.role) {
			case "assistant": {
				this.renderAssistant(message, false, id);
				for (const part of message.content) {
					if (part.type === "toolCall") this.call(part.id, part.name, part.arguments, true);
				}
				const answer = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
				if (answer.trim()) this.lastAnswer = answer;
				const { input, cacheRead, cacheWrite, output } = message.usage;
				const promptTokens = input + cacheRead + cacheWrite;
				this.latestPrompt = promptTokens > 0 ? { input, cacheRead, cacheWrite } : undefined;
				if (promptTokens > 0) this.contextTokens = promptTokens + output;
				break;
			}
			case "toolResult": {
				const tool = this.tools.get(message.toolCallId) ?? this.call(message.toolCallId, message.toolName, {}, true);
				this.putTool({
					...tool,
					status: message.isError ? "error" : "success",
					durationMs: message.durationMs ?? tool.durationMs,
					partial: false,
					result: message,
				});
				break;
			}
			case "user": {
				this.closeGroup();
				this.tools.clear();
				this.groups.clear();
				const text = messageText(message.content);
				const skill = /^<skill name="([^"]+)" location="[^"]*">\s*([\s\S]*?)<\/skill>\s*([\s\S]*)$/.exec(text);
				if (skill?.[1] && skill[2] !== undefined)
					this.upsert({ kind: "skill", id: `${id}:skill`, revision: 0, name: skill[1], content: skill[2] });
				const body = skill ? (skill[3] ?? "") : text;
				const images =
					typeof message.content === "string" ? 0 : message.content.filter((part) => part.type === "image").length;
				const display = [body, images ? `[${images} image attachment${images === 1 ? "" : "s"}]` : ""]
					.filter(Boolean)
					.join("\n");
				if (display) this.upsert({ kind: "user", id, revision: 0, text: display });
				break;
			}
			case "bashExecution":
				this.closeGroup();
				this.upsert({
					...message,
					kind: "bashMode",
					id,
					revision: 0,
					excludeFromContext: message.excludeFromContext === true,
					status: message.cancelled || message.exitCode !== 0 ? "error" : "success",
				});
				break;
			case "custom":
				if (!message.display) break;
				this.closeGroup();
				this.upsert({
					kind: "custom",
					id,
					revision: 0,
					message,
					renderer: this.runtime.extensionRunner.getMessageRenderer(message.customType),
				});
				break;
		}
	}

	private renderAssistant(message: AssistantMessage, streaming: boolean, id?: string): void {
		const active = this.assistant;
		const content = message.content.map((part) => ({ ...part }));
		const hasThinking = content.some((part) => part.type === "thinking" && part.thinking.trim());
		const hasBody = content.some((part) => part.type === "text" && part.text.trim());
		const visible = hasBody || hasThinking;
		if (visible && !this.assistantVisible) this.closeGroup();
		const now = Date.now();
		const started = active?.thinkingStartedAt ?? (streaming && hasThinking ? now : undefined);
		const thinkingEnded = !streaming || content.some((part) => part.type === "text" || part.type === "toolCall");
		const item: AssistantItem = {
			kind: "assistant",
			id: active?.id ?? id ?? this.id("assistant"),
			revision: 0,
			content,
			stopReason: message.stopReason,
			errorMessage: message.errorMessage,
			streaming,
			thinkingStartedAt: started,
			thinkingDurationMs:
				active?.thinkingDurationMs ?? (thinkingEnded && started !== undefined ? now - started : undefined),
		};
		this.assistant = streaming ? item : undefined;
		this.assistantVisible = streaming && visible;
		if (hasBody || hasThinking || active || message.stopReason === "error" || message.stopReason === "aborted") {
			this.upsert(item);
		}
	}

	private call(id: string, name: string, args: unknown, complete: boolean): ToolItem {
		const prior = this.tools.get(id);
		if (prior?.argsComplete) return prior;
		const item: ToolItem = {
			kind: "tool",
			id: prior?.id ?? this.id("tool"),
			revision: 0,
			toolCallId: id,
			toolName: name,
			args: toolArgs(args),
			argsComplete: complete,
			status: this.replaying ? "success" : "queued",
			partial: false,
			renderers: prior
				? prior.renderers
				: this.runtime.extensionRunner.resolveToolRenderers(name, () => {
						const definition = this.runtime.getToolDefinition(name);
						if (!definition) return;
						const { renderCall, renderResult, renderShell } = definition;
						if (renderCall || renderResult || renderShell) return { renderCall, renderResult, renderShell };
					}),
		};
		this.putTool(item);
		return item;
	}

	private toolEvent(event: ToolEvent): void {
		const id = event.toolCallId;
		const tool = this.tools.get(id) ?? this.call(id, event.toolName, "args" in event ? event.args : {}, true);
		switch (event.type) {
			case "tool_execution_start":
				this.putTool({
					...tool,
					args: toolArgs(event.args),
					argsComplete: true,
					status: "running",
					startedAt: Date.now(),
				});
				break;
			case "tool_execution_update":
				this.putTool({
					...tool,
					partial: true,
					result: { ...event.partialResult, isError: event.partialResult.isError ?? false },
				});
				break;
			case "tool_execution_end":
				this.putTool({
					...tool,
					status: event.isError ? "error" : "success",
					durationMs: event.durationMs,
					partial: false,
					result: { ...event.result, isError: event.isError },
				});
				break;
		}
	}

	private putTool(item: ToolItem): void {
		const existing = this.tools.has(item.toolCallId);
		this.tools.set(item.toolCallId, item);
		const { toolCallId, toolName, args, status, renderers } = item;
		if (!exploreName(toolName) || renderers?.renderCall || renderers?.renderResult) {
			if (!existing) this.closeGroup();
			this.upsert(item);
			return;
		}
		const priorGroup = this.groups.get(toolCallId);
		const group = priorGroup ? this.groups.get(priorGroup.entries[0]?.toolCallId ?? "") : this.openGroup;
		const row: ExploreEntry = { toolCallId, toolName, args, status };
		const entries =
			priorGroup && group
				? group.entries.map((entry) => (entry.toolCallId === toolCallId ? row : entry))
				: [...(group?.entries ?? []), row];
		const next: ExploreItem = {
			kind: "explore",
			id: group?.id ?? this.id("explore"),
			revision: 0,
			entries,
			open: group?.open ?? true,
			replayed: this.replaying,
			startedAt: group?.startedAt ?? Date.now(),
			durationMs: group?.durationMs,
		};
		this.groups.set(toolCallId, next);
		const anchor = entries[0]?.toolCallId;
		if (anchor) this.groups.set(anchor, next);
		if (next.open) this.openGroup = next;
		this.upsert(next);
	}

	private closeGroup(): void {
		const group = this.openGroup;
		if (!group) return;
		this.openGroup = undefined;
		const closed = {
			...group,
			open: false,
			durationMs: group.startedAt === undefined ? undefined : Date.now() - group.startedAt,
		};
		const anchor = group.entries[0]?.toolCallId;
		if (anchor) this.groups.set(anchor, closed);
		this.upsert(closed);
	}
}
