import type { UiColor } from "../../config/index.ts";
import type { SessionEntry, SessionTreeNode } from "../../session/index.ts";
import { shortenHome } from "../text/paths.ts";
import { sanitizeLine } from "../text/sanitize.ts";

/** Which entries the tree shows. */
export type TreeFilter = "default" | "no-tools" | "user-only" | "labeled-only" | "all";

export const TREE_FILTERS: readonly TreeFilter[] = ["default", "no-tools", "user-only", "labeled-only", "all"];

/** One visible row of the tree, laid out. */
export interface TreeRow {
	readonly node: SessionTreeNode;
	/** Gutters and connector before the entry text: `│  ├─ `; the connector's middle cell carries the fold mark. */
	readonly prefix: string;
	readonly hasConnector: boolean;
	readonly foldable: boolean;
	readonly folded: boolean;
	readonly onActivePath: boolean;
}

/** An entry's text in parts, so it can be searched plain and drawn styled. */
export interface EntryText {
	readonly role?: { readonly text: string; readonly color: UiColor };
	readonly body: string;
	readonly bodyColor?: UiColor;
}

interface ToolCallInfo {
	readonly name: string;
	readonly args: Readonly<Record<string, unknown>>;
}

export interface TreeLayoutInput {
	readonly roots: readonly SessionTreeNode[];
	readonly currentLeafId: string | null;
	readonly filter: TreeFilter;
	readonly query: string;
	readonly folded: ReadonlySet<string>;
	readonly homeDir?: string;
}

interface Visible {
	readonly node: SessionTreeNode;
	readonly children: Visible[];
	/** Visible descendants exist, even when folding hides them. */
	hasChildren: boolean;
}

/**
 * The visible rows of a session tree: entries the filter and search reject are skipped and their visible
 * descendants attach to the nearest visible ancestor; folded entries hide their descendants. Indentation grows only
 * at branch points, so a linear conversation stays in one column. Iterative, so deep sessions cannot overflow the
 * stack.
 */
export function layoutTree(input: TreeLayoutInput): TreeRow[] {
	const toolCalls = collectToolCalls(input.roots);
	const activePath = activePathIds(input.roots, input.currentLeafId);
	const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean);
	const isVisible = (node: SessionTreeNode) =>
		passesFilter(node, input.filter, input.currentLeafId) &&
		(terms.length === 0 || matchesTerms(node, terms, toolCalls, input.homeDir));
	const forest = visibleForest(input.roots, isVisible, input.folded);
	return flatten(forest, input.folded, activePath);
}

function visibleForest(
	roots: readonly SessionTreeNode[],
	isVisible: (node: SessionTreeNode) => boolean,
	folded: ReadonlySet<string>,
): Visible[] {
	const forest: Visible[] = [];
	type Frame = { node: SessionTreeNode; parent: Visible | undefined; hidden: boolean };
	const stack: Frame[] = [...roots].reverse().map((node) => ({ node, parent: undefined, hidden: false }));
	for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
		let parent = frame.parent;
		if (isVisible(frame.node)) {
			if (parent) parent.hasChildren = true;
			const visible: Visible = { node: frame.node, children: [], hasChildren: false };
			if (!frame.hidden) (parent ? parent.children : forest).push(visible);
			parent = visible;
		}
		const hidden =
			frame.hidden || (parent !== undefined && parent.node === frame.node && folded.has(frame.node.entry.id));
		for (let index = frame.node.children.length - 1; index >= 0; index--) {
			const child = frame.node.children[index];
			if (child) stack.push({ node: child, parent, hidden });
		}
	}
	return forest;
}

function flatten(forest: readonly Visible[], folded: ReadonlySet<string>, activePath: ReadonlySet<string>): TreeRow[] {
	const rows: TreeRow[] = [];
	type Frame = { visible: Visible; lead: string; connector: "none" | "mid" | "last"; branchChild: boolean };
	const stack: Frame[] = [...forest]
		.reverse()
		.map((visible) => ({ visible, lead: "", connector: "none", branchChild: forest.length > 1 }));
	for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
		const { visible, lead, connector } = frame;
		const id = visible.node.entry.id;
		const isFolded = folded.has(id) && visible.hasChildren;
		const foldable = visible.hasChildren && frame.branchChild;
		const mark = isFolded ? "⊞" : foldable ? "⊟" : "─";
		const prefix = connector === "none" ? lead : `${lead}${connector === "mid" ? "├" : "└"}${mark} `;
		rows.push({
			node: visible.node,
			prefix,
			hasConnector: connector !== "none",
			foldable,
			folded: isFolded,
			onActivePath: activePath.has(id),
		});
		const childLead = connector === "none" ? lead : `${lead}${connector === "mid" ? "│  " : "   "}`;
		const children = visible.children;
		const branch = children.length > 1;
		for (let index = children.length - 1; index >= 0; index--) {
			const child = children[index];
			if (child === undefined) continue;
			stack.push({
				visible: child,
				lead: childLead,
				connector: branch ? (index === children.length - 1 ? "last" : "mid") : "none",
				branchChild: branch,
			});
		}
	}
	return rows;
}

const SETTINGS_ENTRY_TYPES = new Set([
	"label",
	"context_edit",
	"custom",
	"model_change",
	"thinking_level_change",
	"session_info",
]);

/**
 * Whether the default view hides an entry as bookkeeping: usage records, settings changes, labels, custom entries
 * (among them the context fold and unfold records) and hidden custom messages (fold reminders).
 */
export function isBookkeeping(entry: SessionEntry): boolean {
	return (
		entry.type === "usage" ||
		SETTINGS_ENTRY_TYPES.has(entry.type) ||
		(entry.type === "custom_message" && !entry.display)
	);
}

/**
 * Whether the filter shows an entry. Usage records never show; assistant messages without text only when they
 * failed or are the current leaf.
 */
function passesFilter(node: SessionTreeNode, filter: TreeFilter, currentLeafId: string | null): boolean {
	const entry = node.entry;
	if (entry.type === "usage") return false;
	if (entry.type === "message" && entry.message.role === "assistant" && entry.id !== currentLeafId) {
		const message = entry.message;
		const failed = message.stopReason !== "stop" && message.stopReason !== "toolUse";
		if (!hasText(message.content) && !failed) return false;
	}
	const bookkeeping = isBookkeeping(entry);
	if (entry.type === "message" && entry.message.role === "system") return filter === "all";
	switch (filter) {
		case "user-only":
			return entry.type === "message" && entry.message.role === "user";
		case "no-tools":
			return !bookkeeping && !(entry.type === "message" && entry.message.role === "toolResult");
		case "labeled-only":
			return node.label !== undefined;
		case "all":
			return true;
		case "default":
			return !bookkeeping;
	}
}

function matchesTerms(
	node: SessionTreeNode,
	terms: readonly string[],
	toolCalls: ReadonlyMap<string, ToolCallInfo>,
	homeDir: string | undefined,
): boolean {
	const text = describeEntry(node.entry, toolCalls, homeDir);
	const haystack = `${text.role?.text ?? ""}${text.body} ${node.label ?? ""}`.toLowerCase();
	return terms.every((term) => haystack.includes(term));
}

/** Tool calls of all assistant messages by id, so tool results can name their call. */
export function collectToolCalls(roots: readonly SessionTreeNode[]): Map<string, ToolCallInfo> {
	const calls = new Map<string, ToolCallInfo>();
	const stack = [...roots];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		const entry = node.entry;
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const block of entry.message.content) {
				if (block.type === "toolCall") calls.set(block.id, { name: block.name, args: block.arguments });
			}
		}
		stack.push(...node.children);
	}
	return calls;
}

function activePathIds(roots: readonly SessionTreeNode[], leafId: string | null): Set<string> {
	const parents = new Map<string, string | null>();
	const stack = [...roots];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		parents.set(node.entry.id, node.entry.parentId);
		stack.push(...node.children);
	}
	const path = new Set<string>();
	for (let id = leafId; id !== null && !path.has(id); id = parents.get(id) ?? null) path.add(id);
	return path;
}

/** How the tree names an entry: a coloured role and a one-line body. */
export function describeEntry(
	entry: SessionEntry,
	toolCalls: ReadonlyMap<string, ToolCallInfo>,
	homeDir: string | undefined,
): EntryText {
	switch (entry.type) {
		case "message":
			return describeMessage(entry, toolCalls, homeDir);
		case "custom_message":
			return {
				role: { text: `[${sanitizeLine(entry.customType)}]: `, color: "customMessageLabel" },
				body: oneLine(entry.content),
			};
		case "compaction":
			return { body: `[compaction: ${Math.round(entry.tokensBefore / 1000)}k tokens]`, bodyColor: "borderAccent" };
		case "branch_summary":
			return { role: { text: "[branch summary]: ", color: "warning" }, body: oneLine(entry.summary) };
		case "model_change":
			return { body: `[model: ${sanitizeLine(entry.modelId)}]`, bodyColor: "dim" };
		case "thinking_level_change":
			return { body: `[thinking: ${sanitizeLine(entry.thinkingLevel)}]`, bodyColor: "dim" };
		case "custom":
			return { body: `[custom: ${sanitizeLine(entry.customType)}]`, bodyColor: "dim" };
		case "context_edit":
			return {
				body: `[context ${entry.replacement === null ? "omit" : "replace"}: ${entry.targetId}]`,
				bodyColor: "dim",
			};
		case "label":
			return { body: `[label: ${sanitizeLine(entry.label ?? "(cleared)")}]`, bodyColor: "dim" };
		case "session_info":
			return { body: `[title: ${sanitizeLine(entry.name ?? "empty")}]`, bodyColor: "dim" };
		case "usage":
			return { body: `[usage: ${sanitizeLine(entry.kind)}]`, bodyColor: "dim" };
	}
}

function describeMessage(
	entry: Extract<SessionEntry, { type: "message" }>,
	toolCalls: ReadonlyMap<string, ToolCallInfo>,
	homeDir: string | undefined,
): EntryText {
	const message = entry.message;
	switch (message.role) {
		case "user":
			return { role: { text: "user: ", color: "accent" }, body: oneLine(message.content) };
		case "assistant": {
			const role = { text: "assistant: ", color: "success" } as const;
			const text = oneLine(message.content);
			if (text !== "") return { role, body: text };
			if (message.stopReason === "aborted") return { role, body: "(aborted)", bodyColor: "muted" };
			if (message.errorMessage)
				return { role, body: sanitizeLine(message.errorMessage).trim().slice(0, 80), bodyColor: "error" };
			return { role, body: "(no content)", bodyColor: "muted" };
		}
		case "toolResult": {
			const call = toolCalls.get(message.toolCallId);
			return { body: call ? formatToolCall(call, homeDir) : `[${sanitizeLine(message.toolName)}]`, bodyColor: "muted" };
		}
		case "bashExecution":
			return { body: `[bash]: ${sanitizeLine(message.command).trim()}`, bodyColor: "dim" };
		default:
			return { body: `[${message.role}]`, bodyColor: "dim" };
	}
}

function formatToolCall(call: ToolCallInfo, homeDir: string | undefined): string {
	const text = (value: unknown, fallback = "") => sanitizeLine(typeof value === "string" ? value : fallback);
	const path = (value: unknown, fallback = "") => shortenHome(text(value, fallback), homeDir);
	const args = call.args;
	switch (call.name) {
		case "read":
			return `[read: ${path(args.path ?? args.file_path)}${readRange(args.offset, args.limit)}]`;
		case "write":
		case "edit":
			return `[${call.name}: ${path(args.path ?? args.file_path)}]`;
		case "bash": {
			const command = text(args.command).trim();
			return `[bash: ${command.slice(0, 50)}${command.length > 50 ? "..." : ""}]`;
		}
		case "grep":
			return `[grep: /${text(args.pattern)}/ in ${path(args.path, ".")}]`;
		case "find":
			return `[find: ${text(args.pattern)} in ${path(args.path, ".")}]`;
		case "ls":
			return `[ls: ${path(args.path, ".")}]`;
		default: {
			const json = sanitizeLine(JSON.stringify(args));
			return `[${sanitizeLine(call.name)}: ${json.slice(0, 40)}${json.length > 40 ? "..." : ""}]`;
		}
	}
}

function readRange(offset: unknown, limit: unknown): string {
	const start = typeof offset === "number" && offset > 0 ? offset : 1;
	if (typeof limit === "number") return `:${start}-${start + limit - 1}`;
	return typeof offset === "number" ? `:${start}` : "";
}

function hasText(content: unknown): boolean {
	return oneLine(content) !== "";
}

/** The text blocks of message content (or a plain string) as one trimmed line. */
function oneLine(content: unknown): string {
	if (typeof content === "string") return sanitizeLine(content).trim();
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const block of content) {
		if (typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block) {
			if (typeof block.text === "string") texts.push(block.text);
		}
	}
	return sanitizeLine(texts.join(" ")).trim();
}
