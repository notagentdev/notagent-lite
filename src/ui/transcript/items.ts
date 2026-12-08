import type { AssistantMessage, ImageContent, JsonValue, TextContent, Usage } from "@earendil-works/pi-ai";
import type { MessageRenderer, ToolRenderers } from "../../extensions/index.ts";
import type { CustomMessage } from "../../session/index.ts";
import type { DotState } from "../primitives/dot.ts";
import type { CompactionReason } from "../status/indicator.ts";

/**
 * Presentation data of the transcript. Every item has a stable id and a revision that its owner raises whenever
 * the item changes; the view re-renders an item only when its revision (or the width, theme or expansion)
 * changes. Times are milliseconds of the host clock. Strings may come straight from the model, tools, files or
 * extensions: the transcript neutralises them when an item enters it (see `neutralizeItem`).
 */
export type TranscriptItem =
	| UserItem
	| AssistantItem
	| ToolItem
	| ExploreItem
	| BashModeItem
	| CompactionItem
	| BranchSummaryItem
	| SkillItem
	| CustomItem
	| NoticeItem
	| CompactionProgressItem;

interface ItemBase {
	readonly id: string;
	readonly revision: number;
}

export interface UserItem extends ItemBase {
	readonly kind: "user";
	readonly text: string;
}

export interface AssistantItem extends ItemBase {
	readonly kind: "assistant";
	readonly content: AssistantMessage["content"];
	readonly stopReason: AssistantMessage["stopReason"];
	readonly errorMessage?: string;
	/** Retries made before the message was aborted. */
	readonly retryAttempts?: number;
	readonly streaming: boolean;
	/** When the first non-blank thinking arrived; absent for messages loaded from a session. */
	readonly thinkingStartedAt?: number;
	/** The frozen thinking time once text or a tool call followed; absent for loaded messages. */
	readonly thinkingDurationMs?: number;
}

/** A tool result as it arrives; partial results keep a row running. */
export interface ToolResultData {
	readonly content: readonly (TextContent | ImageContent)[];
	readonly details?: unknown;
	/** Structured output for programmatic callers, passed to the tool's renderer unchanged (an explicit null stays). */
	readonly structuredContent?: JsonValue;
	/** Usage of the tool's own execution, passed to the tool's renderer unchanged. */
	readonly usage?: Usage;
	readonly isError: boolean;
}

export interface ToolItem extends ItemBase {
	readonly kind: "tool";
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly argsComplete: boolean;
	readonly status: DotState;
	/** When execution started; drives the `[E / T]` suffix and partial timings. */
	readonly startedAt?: number;
	/** Execution time from the final result. */
	readonly durationMs?: number;
	readonly result?: ToolResultData;
	readonly partial: boolean;
	/** Renderers of the tool's definition (extension tools); absent for built-in tools. */
	readonly renderers?: ToolRenderers;
	readonly writePreview?: readonly string[];
	/** The skill a `read` of its file loads, with the estimated tokens of the loaded text once it arrived. */
	readonly skill?: { readonly name: string; readonly tokens?: number };
	/** Diff preview of an `edit` call, computed by the host from the file before the result arrives. */
	readonly editPreview?:
		| { readonly kind: "diff"; readonly diff: string }
		| { readonly kind: "error"; readonly error: string };
}

export type ExploreToolName = "read" | "grep" | "find" | "ls";

export interface ExploreEntry {
	readonly toolCallId: string;
	readonly toolName: ExploreToolName;
	readonly args: Readonly<Record<string, unknown>>;
	readonly status: DotState;
}

export interface ExploreTotals {
	readonly reads: number;
	readonly searches: number;
	readonly listings: number;
	readonly failed: number;
	readonly running: number;
	readonly queued: number;
}

/** Consecutive read-only calls grouped into one block. */
export interface ExploreItem extends ItemBase {
	readonly kind: "explore";
	readonly entries: readonly ExploreEntry[];
	/** Indexed totals maintained by a streaming owner. */
	readonly totals?: ExploreTotals;
	/** Still accepting calls: no other row, message or the end of the run has closed it. */
	readonly open: boolean;
	/** Loaded from a session: settled, without a runtime. */
	readonly replayed: boolean;
	readonly startedAt?: number;
	readonly durationMs?: number;
}

/** A `!command` / `!!command` run from the editor. */
export interface BashModeItem extends ItemBase {
	readonly kind: "bashMode";
	readonly command: string;
	readonly excludeFromContext: boolean;
	readonly status: "running" | "success" | "error";
	readonly output: string;
	readonly exitCode?: number;
	readonly cancelled: boolean;
	readonly fullOutputPath?: string;
}

export interface CompactionItem extends ItemBase {
	readonly kind: "compaction";
	readonly tokensBefore: number;
	readonly tokensAfter?: number;
	readonly summary: string;
}

export interface BranchSummaryItem extends ItemBase {
	readonly kind: "branchSummary";
	readonly summary: string;
}

export interface SkillItem extends ItemBase {
	readonly kind: "skill";
	readonly name: string;
	readonly content: string;
}

export interface CustomItem extends ItemBase {
	readonly kind: "custom";
	readonly message: CustomMessage;
	/** The extension's renderer for the message type, if one is registered. */
	readonly renderer?: MessageRenderer;
}

/**
 * A one-line notice. `error` is `Error: …` at the output padding, `warning` is `Warning: …`, `status` is dim
 * (replace it in place while it is the last item), `failure` is an error text without prefix (auto-compaction).
 */
export interface NoticeItem extends ItemBase {
	readonly kind: "notice";
	readonly level: "error" | "warning" | "status" | "failure";
	readonly text: string;
}

/** The compaction indicator, shown in the transcript while a compaction runs. */
export interface CompactionProgressItem extends ItemBase {
	readonly kind: "compactionProgress";
	readonly reason: CompactionReason;
	readonly startedAt: number;
}
