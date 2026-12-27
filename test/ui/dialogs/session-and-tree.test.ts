import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { SessionEntry, SessionInfo, SessionTreeNode } from "../../../src/session/types.ts";
import { formatAge, SessionSelector } from "../../../src/ui/dialogs/session-selector.ts";
import { layoutTree } from "../../../src/ui/dialogs/tree-model.ts";
import { TreeSelector } from "../../../src/ui/dialogs/tree-selector.ts";
import { expectExactWidth, frame, WIDTHS } from "../helpers.ts";
import { dialogContext, KEY, typeText } from "./dialog-helpers.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

function session(path: string, extra: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path,
		id: path,
		cwd: "/home/dev/demo",
		created: new Date(NOW - 7_200_000),
		modified: new Date(NOW - 3_600_000),
		messageCount: 4,
		firstMessage: `first message of ${path}`,
		allMessagesText: "",
		...extra,
	};
}

const sessionRows = (selector: SessionSelector, width = 70) =>
	frame(selector.render(width)).filter((row) => / \d+ (now|\d+(m|h|d|w|mo|y))$/.test(row));

describe("session selector", () => {
	const current = [
		session("a.jsonl", { modified: new Date(NOW - 120_000) }),
		session("b.jsonl", { name: "named session", modified: new Date(NOW - 3 * 86_400_000), messageCount: 12 }),
	];

	it("lists sessions newest first with count and age, the current and named ones coloured", () => {
		const ctx = dialogContext();
		const selector = new SessionSelector(ctx, {
			currentSessions: current,
			currentSessionPath: "a.jsonl",
			now: NOW,
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		const rows = sessionRows(selector);
		expect(rows[0]).toMatch(/^ › first message of a\.jsonl +4 2m$/);
		expect(rows[1]).toMatch(/^ {3}named session +12 3d$/);
		const styled = selector.render(70).join("");
		expect(styled).toContain(ctx.theme.fg("warning", "named session"));
		expect(styled).toContain(ctx.theme.getBgAnsi("selectedBg"));
	});

	it("searches words and phrases, sorts by relevance and filters named sessions", () => {
		const selector = new SessionSelector(dialogContext(), {
			currentSessions: current,
			now: NOW,
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		typeText(selector, '"named session"');
		expect(sessionRows(selector)).toHaveLength(1);
		for (let index = 0; index < 15; index++) selector.handleInput(KEY.backspace);
		selector.handleInput(KEY.ctrlN);
		expect(sessionRows(selector)).toHaveLength(1);
		selector.handleInput(KEY.ctrlS);
		expect(frame(selector.render(70)).join("\n")).toContain("Sort: relevance  Name: named");
	});

	it("switches to all projects, waiting for them to load", () => {
		const selector = new SessionSelector(dialogContext(), {
			currentSessions: current,
			now: NOW,
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		selector.handleInput(KEY.tab);
		expect(frame(selector.render(70))).toContain("  Loading sessions…");
		selector.setAllSessions([session("other.jsonl", { cwd: "/srv/other" })]);
		expect(sessionRows(selector)[0]).toMatch(/first message of other\.jsonl +\/srv\/other 4 1h$/);
	});

	it("deletes after confirmation and renames through callbacks", () => {
		const calls: string[] = [];
		const selector = new SessionSelector(dialogContext(), {
			currentSessions: current,
			now: NOW,
			onSelect: (picked) => calls.push(`select ${picked.path}`),
			onCancel: () => undefined,
			onDelete: (picked) => calls.push(`delete ${picked.path}`),
			onRename: (picked) => calls.push(`rename ${picked.path}`),
		});
		selector.handleInput(KEY.ctrlD);
		expect(frame(selector.render(70)).join("\n")).toContain("Delete session? enter confirm · escape/ctrl+c cancel");
		selector.handleInput(KEY.escape);
		selector.handleInput(KEY.ctrlD);
		selector.handleInput(KEY.enter);
		expect(sessionRows(selector)).toHaveLength(1);
		selector.handleInput(KEY.ctrlR);
		selector.handleInput(KEY.enter);
		expect(calls).toEqual(["delete a.jsonl", "rename b.jsonl", "select b.jsonl"]);
	});

	it("formats ages like pi", () => {
		expect(
			[0, 300_000, 3 * 3_600_000, 2 * 86_400_000, 8 * 86_400_000, 40 * 86_400_000, 400 * 86_400_000].map(formatAge),
		).toEqual(["now", "5m", "3h", "2d", "1w", "1mo", "1y"]);
	});

	it("renders only the window of 10 000 sessions and fits every width", () => {
		const many = Array.from(Array(10_000).keys(), (index) => session(`s${index}.jsonl`));
		const selector = new SessionSelector(dialogContext(), {
			currentSessions: many,
			now: NOW,
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		selector.render(80);
		expect(selector.stats.itemRenders).toBe(10);
		for (const width of WIDTHS) expectExactWidth(selector.render(width), width);
	});
});

function base(id: string, parentId: string | null) {
	return { id, parentId, timestamp: new Date(NOW).toISOString() };
}

function user(id: string, parentId: string | null, text: string): SessionEntry {
	return { ...base(id, parentId), type: "message", message: { role: "user", content: text, timestamp: 0 } };
}

function assistant(id: string, parentId: string, text: string, extra: Partial<AssistantMessage> = {}): SessionEntry {
	const message: AssistantMessage = {
		role: "assistant",
		content: text
			? [{ type: "text", text }]
			: [{ type: "toolCall", id: `call-${id}`, name: "read", arguments: { path: "src/a.ts" } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: text ? "stop" : "toolUse",
		timestamp: 0,
		...extra,
	};
	return { ...base(id, parentId), type: "message", message };
}

/** u1 → a1 → (branch) u2 → a2, and u3 → a3 (current leaf); a fold record and a model change on the way. */
function sampleTree(): SessionTreeNode[] {
	const node = (value: SessionEntry, children: SessionTreeNode[] = [], label?: string): SessionTreeNode => ({
		entry: value,
		children,
		label,
	});
	return [
		node(user("u1", null, "fix the parser"), [
			node(assistant("a1", "u1", "Looking at it."), [
				node({ ...base("m1", "a1"), type: "model_change", provider: "p", modelId: "x" }, [
					node(user("u2", "m1", "first attempt"), [node(assistant("a2", "u2", "Tried A."))]),
					node(user("u3", "m1", "second attempt"), [
						node({ ...base("f1", "u3"), type: "custom", customType: "context_fold", data: {} }, [
							node(assistant("a3", "f1", "Tried B."), [], "good"),
						]),
					]),
				]),
			]),
		]),
	];
}

const treeRows = (selector: TreeSelector, width = 70) => frame(selector.render(width)).slice(5, -5);

describe("tree layout", () => {
	it("keeps linear chains in one column and indents branches with connectors", () => {
		const rows = layoutTree({
			roots: sampleTree(),
			currentLeafId: "a3",
			filter: "default",
			query: "",
			folded: new Set(),
		});
		expect(rows.map((row) => `${row.prefix}${row.node.entry.id}`)).toEqual([
			"u1",
			"a1",
			"├⊟ u2",
			"│  a2",
			"└⊟ u3",
			"   a3",
		]);
		expect(rows.filter((row) => row.onActivePath).map((row) => row.node.entry.id)).toEqual(["u1", "a1", "u3", "a3"]);
	});

	it("hides bookkeeping by default and shows it in the all view", () => {
		const all = layoutTree({ roots: sampleTree(), currentLeafId: "a3", filter: "all", query: "", folded: new Set() });
		expect(all.map((row) => row.node.entry.id)).toEqual(["u1", "a1", "m1", "u2", "a2", "u3", "f1", "a3"]);
	});

	it("handles a 20 000-entry chain without recursion", () => {
		let root: SessionTreeNode | undefined;
		for (let index = 20_000; index >= 0; index--) {
			root = {
				entry: user(`n${index}`, index === 0 ? null : `n${index - 1}`, `m${index}`),
				children: root ? [root] : [],
			};
		}
		const rows = layoutTree({
			roots: root ? [root] : [],
			currentLeafId: null,
			filter: "default",
			query: "",
			folded: new Set(),
		});
		expect(rows).toHaveLength(20_001);
	});
});

describe("tree selector", () => {
	it("draws the tree with the current leaf selected, the active path and labels", () => {
		const ctx = dialogContext();
		const selector = new TreeSelector(ctx, {
			roots: sampleTree(),
			currentLeafId: "a3",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		expect(treeRows(selector)).toEqual([
			"  • user: fix the parser",
			"  • assistant: Looking at it.",
			"  ├⊟ user: first attempt",
			"  │  assistant: Tried A.",
			"  └⊟ • user: second attempt",
			"›    • [good] assistant: Tried B.",
			"  (6/6)",
		]);
		const styled = selector.render(70).join("");
		expect(styled).toContain(ctx.theme.fg("warning", "[good] "));
		expect(styled).toContain(ctx.theme.fg("accent", "user: "));
	});

	it("folds a branch and unfolds it again", () => {
		const selector = new TreeSelector(dialogContext(), {
			roots: sampleTree(),
			currentLeafId: "a3",
			initialSelectedId: "u2",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		selector.handleInput(KEY.ctrlLeft);
		expect(treeRows(selector)).toEqual([
			"  • user: fix the parser",
			"  • assistant: Looking at it.",
			"› ├⊞ user: first attempt",
			"  └⊟ • user: second attempt",
			"     • [good] assistant: Tried B.",
			"  (3/5)",
		]);
		selector.handleInput(KEY.ctrlRight);
		expect(treeRows(selector)).toHaveLength(7);
	});

	it("filters with the filter keys and shows the mode", () => {
		const selector = new TreeSelector(dialogContext(), {
			roots: sampleTree(),
			currentLeafId: "a3",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		selector.handleInput(KEY.ctrlU);
		expect(treeRows(selector)).toEqual([
			"  • user: fix the parser",
			"  ├─ user: first attempt",
			"› └─ • user: second attempt",
			"  (3/3) [user]",
		]);
		selector.handleInput(KEY.ctrlU);
		expect(treeRows(selector).at(-1)).toBe("  (5/6)");
		selector.handleInput(KEY.ctrlO);
		expect(treeRows(selector).at(-1)).toMatch(/\[no-tools\]$/);
	});

	it("searches by typing, clears the search with cancel, then cancels", () => {
		let cancelled = 0;
		const selector = new TreeSelector(dialogContext(), {
			roots: sampleTree(),
			currentLeafId: "a3",
			onSelect: () => undefined,
			onCancel: () => cancelled++,
		});
		typeText(selector, "tried");
		expect(frame(selector.render(70))[3]).toBe("  Type to search: tried");
		expect(treeRows(selector).filter((row) => row.includes("Tried"))).toHaveLength(2);
		selector.handleInput(KEY.escape);
		expect(treeRows(selector)).toHaveLength(7);
		selector.handleInput(KEY.escape);
		expect(cancelled).toBe(1);
	});

	it("returns to the entry before a search without a match", () => {
		const calls: string[] = [];
		const selector = new TreeSelector(dialogContext(), {
			roots: sampleTree(),
			currentLeafId: "a3",
			onSelect: (id) => calls.push(id),
			onCancel: () => undefined,
		});
		const selectAfter = (query: string, clear: string) => {
			typeText(selector, query);
			expect(treeRows(selector).join("\n")).toContain("No entries found");
			for (const _ of clear === KEY.escape ? [0] : query) selector.handleInput(clear);
			selector.handleInput(KEY.enter);
		};
		// The first letter alone still matches other entries.
		selectAfter("fzz", KEY.escape);
		selectAfter("zz", KEY.backspace);
		selector.handleInput(KEY.up);
		selectAfter("zz", KEY.escape);
		expect(calls).toEqual(["a3", "a3", "u3"]);
	});

	it("deletes a whole character of the search with one key press", () => {
		const selector = new TreeSelector(dialogContext(), {
			roots: sampleTree(),
			currentLeafId: "a3",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		const query = () => frame(selector.render(70))[3]?.replace("  Type to search:", "").trim();
		typeText(selector, "a👍🏽e\u0301");
		selector.handleInput(KEY.backspace);
		expect(query()).toBe("a👍🏽");
		selector.handleInput(KEY.backspace);
		expect(query()).toBe("a");
	});

	it("selects an entry and edits labels through callbacks", () => {
		const calls: string[] = [];
		const roots = sampleTree();
		const selector = new TreeSelector(dialogContext(), {
			roots,
			currentLeafId: "a3",
			onSelect: (id) => calls.push(`select ${id}`),
			onCancel: () => undefined,
			onEditLabel: (id, label) => calls.push(`label ${id} ${label}`),
		});
		selector.handleInput(KEY.shiftL);
		selector.setLabel("a3", "better", "2026-11-25T12:34:00.000Z");
		selector.handleInput("T");
		expect(treeRows(selector)).toContain("›    • [better] 11-25 12:34 assistant: Tried B.");
		selector.handleInput(KEY.up);
		selector.handleInput(KEY.enter);
		expect(calls).toEqual(["label a3 good", "select u3"]);
	});

	it("shows a tool call behind its result and failed assistant messages", () => {
		const call = assistant("a1", "u1", "");
		const result: SessionEntry = {
			...base("r1", "a1"),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-a1",
				toolName: "read",
				content: [],
				isError: false,
				timestamp: 0,
			},
		};
		const failed = assistant("a2", "r1", "", { stopReason: "error", errorMessage: "overloaded" });
		const roots: SessionTreeNode[] = [
			{
				entry: user("u1", null, "go"),
				children: [{ entry: call, children: [{ entry: result, children: [{ entry: failed, children: [] }] }] }],
			},
		];
		const selector = new TreeSelector(dialogContext(), {
			roots,
			currentLeafId: "u1",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		expect(treeRows(selector)).toEqual(["› • user: go", "  [read: src/a.ts]", "  assistant: overloaded", "  (1/3)"]);
	});

	it("renders only its window for a large tree and fits every width", () => {
		let root: SessionTreeNode | undefined;
		for (let index = 10_000; index >= 0; index--) {
			root = {
				entry: user(`n${index}`, index === 0 ? null : `n${index - 1}`, `message ${index} 漢字`),
				children: root ? [root] : [],
			};
		}
		const selector = new TreeSelector(dialogContext(), {
			roots: root ? [root] : [],
			currentLeafId: "n10000",
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		selector.render(80);
		expect(selector.stats.itemRenders).toBe(15);
		for (const width of WIDTHS) expectExactWidth(selector.render(width), width);
	});
});
