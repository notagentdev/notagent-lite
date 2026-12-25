import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import { readFoldRecord } from "../../fold/index.ts";
import { estimateTokens, type SessionEntry } from "../../session/index.ts";
import { previewEdit, TASK_NOTIFICATION_TYPE, writePreviewLines } from "../../tools/index.ts";
import type {
	AssistantItem,
	ExploreEntry,
	ExploreItem,
	ExploreTotals,
	FooterPrompt,
	FooterUsage,
	ToolItem,
	Transcript,
	TranscriptItem,
} from "../../ui/index.ts";
import { taskMessageRenderer, taskToolRenderer } from "../../ui/index.ts";
import { MessageDisplay } from "./message-display.ts";

type ToolEvent = Extract<
	RuntimeEvent,
	{ type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }
>;

export function messageText(content: Extract<AgentMessage, { role: "user" }>["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

type LiveExplore = Omit<ExploreItem, "entries" | "open" | "durationMs" | "totals"> & {
	totals: Record<keyof ExploreTotals, number>;
	dirty: Set<number>;
	entries: ExploreEntry[];
	open: boolean;
	durationMs?: number;
};

function exploreName(name: string): name is ExploreEntry["toolName"] {
	return name === "read" || name === "grep" || name === "find" || name === "ls";
}

/** A path compared the way the file system does: case-insensitive on Windows. */
function samePathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function toolArgs(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
}

export class TranscriptFeed {
	private readonly view: Transcript;
	private readonly runtime: SessionRuntime;
	private readonly tools = new Map<string, ToolItem>();
	/** Reads whose path is still streaming; they are drawn once it is complete. */
	private readonly heldReads = new Set<string>();
	private readonly groups = new Map<string, { group: LiveExplore; index: number }>();
	private readonly dirtyGroups = new Set<LiveExplore>();
	private openGroup?: LiveExplore;
	private assistant?: AssistantItem;
	/** Shows the current message through the MessageDisplay hooks. */
	private display?: MessageDisplay;
	private readonly onDisplay: () => void;
	private pendingAssistant?: AssistantMessage;
	private assistantBlocks: AssistantMessage["content"] = [];
	private readonly changedBlocks = new Map<number, AssistantMessage["content"][number]>();
	private readonly pendingCalls = new Map<
		number,
		{
			call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
			complete: boolean;
		}
	>();
	private readonly editPreviews = new Map<string, Promise<NonNullable<ToolItem["editPreview"]>>>();
	private previewLifetime = new AbortController();
	readonly stats = { assistantSnapshots: 0, exploreUpdates: 0 };
	private assistantVisible = false;
	private revision = 0;
	private serial = 0;
	private replaying = false;
	private replays = 0;
	private totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	latestPrompt?: FooterPrompt;
	contextTokens?: number;
	lastAnswer = "";

	constructor(view: Transcript, runtime: SessionRuntime, onDisplay: () => void = () => undefined) {
		this.view = view;
		this.runtime = runtime;
		this.onDisplay = onDisplay;
	}

	get usage(): FooterUsage {
		return this.totals;
	}

	private refreshContextTokens(): void {
		this.contextTokens = this.runtime.getContextUsage()?.tokens ?? undefined;
	}

	id(prefix: string): string {
		return `${prefix}:${++this.serial}`;
	}

	upsert(item: TranscriptItem): void {
		this.view.upsert({ ...item, revision: ++this.revision });
	}

	private showAssistant(item: AssistantItem): void {
		this.upsert(this.display?.update(item) ?? item);
	}

	private startDisplay(): MessageDisplay | undefined {
		if (!this.runtime.hasMessageDisplay) return undefined;
		const { replays } = this;
		return new MessageDisplay(this.runtime.displayText, (item) => {
			// A replay shows the original messages under new rows.
			if (this.replays !== replays) return;
			this.upsert(item);
			this.onDisplay();
		});
	}

	replay(): void {
		this.pendingAssistant = undefined;
		this.assistantBlocks = [];
		this.changedBlocks.clear();
		this.pendingCalls.clear();
		this.view.clear();
		this.resetPreviews();
		this.tools.clear();
		this.groups.clear();
		this.heldReads.clear();
		this.dirtyGroups.clear();
		this.openGroup = undefined;
		this.assistant = undefined;
		this.assistantVisible = false;
		this.latestPrompt = undefined;
		this.contextTokens = undefined;
		this.lastAnswer = "";
		this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		const session = this.runtime.sessionManager;
		this.replays++;
		this.display = undefined;
		this.replaying = true;
		try {
			for (const entry of session.getBranch()) this.entry(entry);
			this.closeGroup();
			this.flush();
			for (const entry of session.getEntries()) this.charge(entry);
		} finally {
			this.replaying = false;
		}
		this.refreshContextTokens();
	}

	event(event: RuntimeEvent): void {
		switch (event.type) {
			case "message_start":
				if (event.message.role === "assistant") {
					this.pendingAssistant = event.message;
					this.assistantBlocks = event.message.content.map((part) => ({ ...part }));
					this.changedBlocks.clear();
					this.display = this.startDisplay();
					this.assistant = {
						id: this.id("assistant"),
						kind: "assistant",
						revision: 0,
						content: [],
						stopReason: "stop",
						streaming: true,
					};
				}
				break;
			case "message_update":
				if (event.message.role === "assistant") {
					this.pendingAssistant = event.message;
					const delta = event.assistantMessageEvent;
					if ("contentIndex" in delta) {
						const block = event.message.content[delta.contentIndex];
						if (block) this.changedBlocks.set(delta.contentIndex, block);
					}
					this.toolDelta(delta);
				}
				break;
			case "message_end":
				if (event.message.role === "assistant") {
					// The journaled message supersedes unpainted partial blocks and transient tool arguments.
					this.pendingAssistant = undefined;
					this.assistantBlocks = [];
					this.changedBlocks.clear();
					this.pendingCalls.clear();
				}
				if (event.uncommitted) {
					if (event.message.role === "assistant") this.renderAssistant(event.message, false);
				} else {
					this.message(event.message, this.id("message"));
					this.chargeMessage(event.message);
					this.refreshContextTokens();
				}
				break;
			case "tool_execution_args":
				this.updateToolArguments(event.toolCallId, event.args);
				break;
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end":
				this.toolEvent(event);
				break;
			case "entry_appended":
				this.entry(event.entry);
				this.charge(event.entry);
				if (event.entry.type !== "usage") this.refreshContextTokens();
				break;
			case "agent_settled":
				this.refreshContextTokens();
				this.flush();
				this.closeGroup();
				this.resetPreviews();
				this.tools.clear();
				this.groups.clear();
				this.heldReads.clear();
				if (this.assistant) {
					this.showAssistant({ ...this.assistant, streaming: false });
					this.assistant = undefined;
					this.assistantVisible = false;
				}
				break;
		}
	}

	flush(): void {
		const pending = this.pendingAssistant;
		if (pending) {
			this.pendingAssistant = undefined;
			for (const [index, block] of this.changedBlocks) this.assistantBlocks[index] = { ...block };
			this.changedBlocks.clear();
			this.renderAssistant(pending, true, undefined, this.assistantBlocks);
		}
		for (const { call, complete } of this.pendingCalls.values())
			this.call(call.id, call.name, call.arguments, complete);
		this.pendingCalls.clear();
		for (const group of this.dirtyGroups) this.flushExplore(group);
		this.dirtyGroups.clear();
	}

	private toolDelta(event: AssistantMessageEvent): void {
		switch (event.type) {
			case "toolcall_start":
			case "toolcall_delta": {
				const part = event.partial.content[event.contentIndex];
				if (part?.type === "toolCall") this.pendingCalls.set(event.contentIndex, { call: part, complete: false });
				break;
			}
			case "toolcall_end": {
				const call = event.toolCall;
				if (call.name === "edit") this.startEditPreview(call.id, call.arguments);
				this.pendingCalls.set(event.contentIndex, { call, complete: true });
				break;
			}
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
		const fold = readFoldRecord(entry);
		// A fold the model made shows as its tool call; this one has no other row.
		if (fold?.automatic) {
			this.closeGroup();
			this.upsert({
				kind: "notice",
				id: `entry:${entry.id}`,
				revision: 0,
				level: "status",
				text: `Folded ${fold.steps} finished step(s) automatically, about ${fold.foldedTokens} tokens`,
			});
		}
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
			if (!this.replaying) this.refreshContextTokens();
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
				this.resetPreviews();
				this.tools.clear();
				this.groups.clear();
				this.heldReads.clear();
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
					renderer:
						this.runtime.extensionRunner.getMessageRenderer(message.customType) ??
						(message.customType === TASK_NOTIFICATION_TYPE ? taskMessageRenderer : undefined),
				});
				break;
		}
	}

	private renderAssistant(message: AssistantMessage, streaming: boolean, id?: string, content = message.content): void {
		const active = this.assistant;
		this.stats.assistantSnapshots++;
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
			this.showAssistant(item);
		}
		if (!streaming) this.display = undefined;
	}

	resetPreviews(): void {
		this.previewLifetime.abort();
		this.previewLifetime = new AbortController();
		this.editPreviews.clear();
	}

	private startEditPreview(id: string, args: unknown) {
		const existing = this.editPreviews.get(id);
		if (existing) return existing;
		const signal = this.previewLifetime.signal;
		const preview = previewEdit(this.runtime.sessionManager.getCwd(), args, signal)
			.then(({ diff }) => ({ kind: "diff" as const, diff }))
			.catch((error: unknown) => ({
				kind: "error" as const,
				error: error instanceof Error ? error.message : String(error),
			}));
		this.editPreviews.set(id, preview);
		return preview;
	}

	private showEditPreview(item: ToolItem): void {
		const { toolCallId, args } = item;
		const signal = this.previewLifetime.signal;
		const preview = this.startEditPreview(toolCallId, args);
		void preview.then((editPreview) => {
			if (signal.aborted || this.editPreviews.get(toolCallId) !== preview) return;
			const current = this.tools.get(toolCallId);
			if (!current || current.id !== item.id || current.status === "success") return;
			this.putTool({ ...current, editPreview });
		});
	}

	private call(id: string, name: string, args: unknown, complete: boolean): ToolItem {
		const prior = this.tools.get(id);
		if (prior?.argsComplete) return prior;
		const values = name === "edit" ? structuredClone(toolArgs(args)) : toolArgs(args);
		const item: ToolItem = {
			kind: "tool",
			id: prior?.id ?? this.id("tool"),
			revision: 0,
			toolCallId: id,
			toolName: name,
			args: values,
			argsComplete: complete,
			writePreview:
				name === "write" && typeof values.content === "string" ? writePreviewLines(values.content) : undefined,
			status: this.replaying ? "success" : "queued",
			partial: false,
			renderers: prior
				? prior.renderers
				: this.runtime.extensionRunner.resolveToolRenderers(name, () => {
						const definition = this.runtime.getToolDefinition(name);
						if (definition) {
							const { renderCall, renderResult, renderShell } = definition;
							if (renderCall || renderResult || renderShell) return { renderCall, renderResult, renderShell };
						}
						return taskToolRenderer(name);
					}),
		};
		this.putTool(item);
		if (name === "edit" && complete && !this.replaying && !item.renderers?.renderCall) this.showEditPreview(item);
		return item;
	}

	private updateToolArguments(id: string, input: unknown): void {
		const previous = this.tools.get(id);
		if (!previous) return;
		const args = toolArgs(input);
		if (isDeepStrictEqual(args, previous.args)) return;
		this.editPreviews.delete(id);
		const item: ToolItem = {
			...previous,
			args,
			argsComplete: true,
			editPreview: undefined,
			writePreview:
				previous.toolName === "write" && typeof args.content === "string" ? writePreviewLines(args.content) : undefined,
		};
		this.putTool(item);
		if (item.toolName === "edit" && !item.renderers?.renderCall) this.showEditPreview(item);
	}

	private toolEvent(event: ToolEvent): void {
		if (event.parentToolCallId !== undefined) return;
		const id = event.toolCallId;
		const tool =
			event.type === "tool_execution_start"
				? this.call(id, event.toolName, event.args, true)
				: (this.tools.get(id) ?? this.call(id, event.toolName, {}, false));
		switch (event.type) {
			case "tool_execution_start":
				this.putTool({
					...tool,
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

	/** The loaded skill whose file `args.path` names, as the read tool resolves it. */
	private skillAt(args: Readonly<Record<string, unknown>>): string | undefined {
		const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
		const input = raw.startsWith("@") ? raw.slice(1) : raw;
		if (input === "") return undefined;
		const home = input === "~" || input.startsWith("~/") || input.startsWith("~\\");
		const key = samePathKey(
			resolve(this.runtime.sessionManager.getCwd(), home ? join(homedir(), input.slice(1)) : input),
		);
		return this.runtime.resourceLoader.getSkills().skills.find(({ filePath }) => samePathKey(resolve(filePath)) === key)
			?.name;
	}

	private putTool(next: ToolItem): void {
		const plain = !next.renderers?.renderCall && !next.renderers?.renderResult;
		// A read is drawn once its path is complete, so a skill's file can get its own row instead of an explore entry.
		if (next.toolName === "read" && plain && !next.argsComplete && next.status === "queued") {
			if (!this.groups.has(next.toolCallId)) {
				this.tools.set(next.toolCallId, next);
				this.heldReads.add(next.toolCallId);
				return;
			}
		}
		const existing = this.tools.has(next.toolCallId) && !this.heldReads.delete(next.toolCallId);
		const name =
			next.toolName === "read" && plain && !this.groups.has(next.toolCallId) ? this.skillAt(next.args) : undefined;
		const result = next.result;
		const item: ToolItem =
			name === undefined
				? next
				: {
						...next,
						skill: {
							name,
							tokens:
								result && !next.partial && !result.isError
									? estimateTokens({ role: "user", content: [...result.content], timestamp: 0 })
									: undefined,
						},
					};
		this.tools.set(item.toolCallId, item);
		const { toolCallId, toolName, args, status } = item;
		if (!exploreName(toolName) || !plain || item.skill) {
			if (!existing) this.closeGroup();
			this.upsert(item);
			return;
		}
		const previous = this.groups.get(toolCallId);
		const group = previous?.group ??
			this.openGroup ?? {
				kind: "explore",
				id: this.id("explore"),
				revision: 0,
				entries: [],
				totals: { reads: 0, searches: 0, listings: 0, queued: 0, running: 0, failed: 0 },
				dirty: new Set<number>(),
				open: true,
				replayed: this.replaying,
				startedAt: Date.now(),
			};
		const index = previous?.index ?? group.entries.length;
		const old = group.entries[index];
		if (old) countExplore(group.totals, old, -1);
		const entry = { toolCallId, toolName, args, status };
		countExplore(group.totals, entry, 1);
		group.entries[index] = entry;
		group.dirty.add(index);
		this.stats.exploreUpdates++;
		if (!previous) this.groups.set(toolCallId, { group, index });
		if (group.open) this.openGroup = group;
		if (index === 0 && !previous) this.flushExplore(group);
		else this.dirtyGroups.add(group);
	}

	private flushExplore(group: LiveExplore): void {
		const { dirty, totals, ...item } = group;
		this.view.updateExplore({ ...item, totals: { ...totals }, revision: ++this.revision }, dirty);
		dirty.clear();
	}

	private closeGroup(): void {
		const group = this.openGroup;
		if (!group) return;
		this.openGroup = undefined;
		group.open = false;
		group.durationMs = group.startedAt === undefined ? undefined : Date.now() - group.startedAt;
		this.dirtyGroups.delete(group);
		this.flushExplore(group);
	}
}

function countExplore(totals: LiveExplore["totals"], { toolName, status }: ExploreEntry, amount: number): void {
	const kind = toolName === "read" ? "reads" : toolName === "ls" ? "listings" : "searches";
	totals[kind] += amount;
	if (status === "running" || status === "queued") totals[status] += amount;
	else if (status === "error") totals.failed += amount;
}
