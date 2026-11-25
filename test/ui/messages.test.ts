import { describe, expect, it } from "vitest";
import type { CustomItem } from "../../src/ui/transcript/items.ts";
import { darkTheme, expectExactWidth, frame } from "./helpers.ts";
import { assistant, harness, renderAlone } from "./transcript-helpers.ts";

const theme = darkTheme();

describe("user message", () => {
	it("marks the first row with ❯ and keeps the text in column 2", () => {
		expect(frame(renderAlone({ kind: "user", id: "u", revision: 1, text: "fix the failing test" }, 40))).toEqual([
			"❯ fix the failing test",
		]);
	});

	it("aligns wrapped rows under the text (W = 16)", () => {
		expect(
			frame(renderAlone({ kind: "user", id: "u", revision: 1, text: "alpha beta gamma delta epsilon" }, 16)),
		).toEqual(["❯ alpha beta", "  gamma delta", "  epsilon"]);
	});

	it("paints every row on userMessageBg across the full width, marker in text", () => {
		const rows = renderAlone({ kind: "user", id: "u", revision: 1, text: "alpha beta gamma delta epsilon" }, 16);
		expectExactWidth(rows, 16);
		for (const row of rows) expect(row.startsWith(theme.getBgAnsi("userMessageBg"))).toBe(true);
		expect(rows[0]).toContain(theme.fg("text", "❯"));
		expect(rows[0]).toContain(theme.getFgAnsi("userMessageText"));
	});

	it("keeps the user's own list markers and renders headings without #", () => {
		expect(frame(renderAlone({ kind: "user", id: "u", revision: 1, text: "* one\n+ two\n\n### Title" }, 30))).toEqual([
			"❯ * one",
			"  + two",
			"",
			"  Title",
		]);
	});

	it("strips control sequences from the text", () => {
		expect(frame(renderAlone({ kind: "user", id: "u", revision: 1, text: "a\x1b[31mb\x07c" }, 20))).toEqual(["❯ abc"]);
	});
});

describe("assistant message", () => {
	it("has a leading blank row and the ⠿ marker (W = 16)", () => {
		expect(frame(renderAlone(assistant([{ type: "text", text: "alpha beta gamma delta epsilon" }]), 16))).toEqual([
			"",
			"⠿ alpha beta",
			"  gamma delta",
			"  epsilon",
		]);
	});

	it("renders nothing for a message with only a tool call", () => {
		expect(renderAlone(assistant([{ type: "toolCall", id: "c", name: "bash", arguments: {} }]), 40)).toEqual([]);
	});

	it("shows a running thinking heading with its live time", () => {
		const item = assistant([{ type: "thinking", thinking: "pondering" }], { streaming: true, thinkingStartedAt: 0 });
		expect(frame(renderAlone(item, 40, { now: 3200 }))).toEqual(["", "* Thinking (3s)"]);
		expect(frame(renderAlone(item, 40, { now: 500 }))).toEqual(["", "* Thinking"]);
	});

	it("collapses finished thinking behind a muted heading before the answer", () => {
		const item = assistant(
			[
				{ type: "thinking", thinking: "I should first read the test file and check what the assertion expects." },
				{ type: "text", text: "The test fails because …" },
			],
			{ thinkingStartedAt: 0, thinkingDurationMs: 4000 },
		);
		expect(frame(renderAlone(item, 40))).toEqual([
			"",
			"* Thought (4s) (ctrl+o to expand)",
			"",
			"⠿ The test fails because …",
		]);
		const rows = renderAlone(item, 40);
		expect(rows[1]).toContain(theme.fg("muted", "Thought"));
		expect(rows[1]).toContain(theme.fg("thinkingText", "4s"));
		expect(rows[1]).toContain(theme.fg("dim", " (ctrl+o to expand)"));
	});

	it("reveals the italic thinking text in column 2 when expanded", () => {
		const item = assistant(
			[
				{ type: "thinking", thinking: "I should first read the test file and check what the assertion expects." },
				{ type: "text", text: "The test fails because …" },
			],
			{ thinkingDurationMs: 4000 },
		);
		const rows = renderAlone(item, 41, { expanded: true });
		expect(frame(rows)).toEqual([
			"",
			"* Thought (4s) (ctrl+o to collapse)",
			"  I should first read the test file and",
			"  check what the assertion expects.",
			"",
			"⠿ The test fails because …",
		]);
		expect(rows[2]).toContain("\x1b[3m");
		expect(rows[2]).toContain(theme.getFgAnsi("thinkingText"));
	});

	it("shows sub-second final thinking in milliseconds and none for loaded messages", () => {
		const timed = assistant(
			[
				{ type: "thinking", thinking: "x" },
				{ type: "text", text: "y" },
			],
			{ thinkingDurationMs: 523 },
		);
		expect(frame(renderAlone(timed, 60))[1]).toBe("* Thought (523ms) (ctrl+o to expand)");
		const loaded = assistant([
			{ type: "thinking", thinking: "x" },
			{ type: "text", text: "y" },
		]);
		expect(frame(renderAlone(loaded, 60))[1]).toBe("* Thought (ctrl+o to expand)");
	});

	it("keeps the thinking heading on one row in a narrow terminal", () => {
		const item = assistant(
			[
				{ type: "thinking", thinking: "x" },
				{ type: "text", text: "y" },
			],
			{ thinkingDurationMs: 4000 },
		);
		expect(frame(renderAlone(item, 12))[1]).toBe("* Thought...");
	});

	it("drops hidden thinking entirely", () => {
		const { transcript } = harness();
		transcript.setHideThinking(true);
		transcript.upsert(
			assistant([
				{ type: "thinking", thinking: "x" },
				{ type: "text", text: "answer" },
			]),
		);
		expect(frame(transcript.render(40))).toEqual(["", "⠿ answer"]);
	});

	it("adds the stop notices after the content", () => {
		expect(frame(renderAlone(assistant([{ type: "text", text: "partial" }], { stopReason: "length" }), 60))).toEqual([
			"",
			"⠿ partial",
			"",
			" Response was truncated before completion.",
		]);
		expect(frame(renderAlone(assistant([], { stopReason: "error", errorMessage: "boom" }), 60))).toEqual([
			"",
			" Error: boom",
		]);
		expect(
			frame(renderAlone(assistant([], { stopReason: "aborted", errorMessage: "Request was aborted" }), 60)),
		).toEqual(["", " Operation aborted"]);
		expect(frame(renderAlone(assistant([], { stopReason: "aborted", retryAttempts: 2 }), 60))).toEqual([
			"",
			" Aborted after 2 retry attempts",
		]);
	});

	it("shows an answer that is exactly JSON as a fenced block", () => {
		expect(frame(renderAlone(assistant([{ type: "text", text: '{"ok":true}' }]), 40))).toEqual([
			"",
			"⠿ ```json",
			"    {",
			'      "ok": true',
			"    }",
			"  ```",
		]);
	});
});

describe("message blocks", () => {
	it("collapses a compaction summary to one row", () => {
		const item = {
			kind: "compaction",
			id: "c",
			revision: 1,
			tokensBefore: 12345,
			tokensAfter: 3456,
			summary: "Did things.",
		} as const;
		const rows = renderAlone(item, 80);
		expect(frame(rows)).toEqual(["", "● Compaction Compacted from 12,345 → 3,456 tokens (ctrl+o to expand)"]);
		expect(rows[1]).toContain(theme.fg("dim", "●"));
		expect(rows[1]).toContain(theme.bold("Compaction"));
		expect(rows[1]).toContain(theme.fg("dim", "ctrl+o"));
	});

	it("expands a compaction summary under the dot title", () => {
		const item = {
			kind: "compaction",
			id: "c",
			revision: 1,
			tokensBefore: 12345,
			tokensAfter: 3456,
			summary: "Did things.",
		} as const;
		expect(frame(renderAlone(item, 80, { expanded: true }))).toEqual([
			"",
			"● Compaction",
			"  Compacted from 12,345 → 3,456 tokens",
			"",
			"  Did things.",
		]);
	});

	it("shows branch summaries and skills", () => {
		const branch = { kind: "branchSummary", id: "b", revision: 1, summary: "Went left." } as const;
		expect(frame(renderAlone(branch, 60))).toEqual(["", "● Branch Branch summary (ctrl+o to expand)"]);
		expect(frame(renderAlone(branch, 60, { expanded: true }))).toEqual([
			"",
			"● Branch",
			"  Branch Summary",
			"",
			"  Went left.",
		]);
		const skill = { kind: "skill", id: "s", revision: 1, name: "review", content: "Check it." } as const;
		expect(frame(renderAlone(skill, 60))).toEqual(["", "● Skill review (ctrl+o to expand)"]);
		expect(frame(renderAlone(skill, 60, { expanded: true }))).toEqual(["", "● Skill", "  review", "", "  Check it."]);
	});

	it("shows a custom message under its dot title, and nothing when it is not displayed", () => {
		const item: CustomItem = {
			kind: "custom",
			id: "m",
			revision: 1,
			message: {
				role: "custom",
				customType: "note",
				content: "Remember to run the formatter.",
				display: true,
				timestamp: 0,
			},
		};
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Note", "  Remember to run the formatter."]);
		expect(renderAlone({ ...item, message: { ...item.message, display: false } }, 60)).toEqual([]);
	});

	it("uses an extension's message renderer and falls back visibly when it throws", () => {
		const item: CustomItem = {
			kind: "custom",
			id: "m",
			revision: 1,
			message: { role: "custom", customType: "note", content: "body", display: true, timestamp: 0 },
			renderer: (message, options) => ({
				render: () => [`custom ${message.customType} ${options.expanded}`],
				invalidate: () => undefined,
			}),
		};
		expect(frame(renderAlone(item, 40))).toEqual(["", "custom note false"]);
		const failing: CustomItem = {
			...item,
			renderer: () => {
				throw new Error("bad");
			},
		};
		expect(frame(renderAlone(failing, 60))).toEqual([
			"",
			"● Note",
			"  body",
			'  Message renderer for "note" failed: bad',
		]);
	});
});

describe("notices", () => {
	it("draws errors, warnings and status lines after a blank row", () => {
		expect(
			frame(renderAlone({ kind: "notice", id: "n", revision: 1, level: "error", text: "429 rate limit exceeded" }, 60)),
		).toEqual(["", " Error: 429 rate limit exceeded"]);
		const warning = renderAlone({ kind: "notice", id: "n", revision: 1, level: "warning", text: "careful" }, 60);
		expect(frame(warning)).toEqual(["", " Warning: careful"]);
		expect(warning[1]).toContain(theme.getFgAnsi("warning"));
		const status = renderAlone(
			{ kind: "notice", id: "n", revision: 1, level: "status", text: "Tool output: expanded" },
			60,
		);
		expect(frame(status)).toEqual(["", " Tool output: expanded"]);
		expect(status[1]).toContain(theme.getFgAnsi("dim"));
	});

	it("shows compaction in progress as an indicator inside the transcript", () => {
		const item = { kind: "compactionProgress", id: "p", revision: 1, reason: "manual", startedAt: 0 } as const;
		expect(frame(renderAlone(item, 60))).toEqual(["", "", "* Compacting context... (escape to cancel)"]);
	});
});

it("keeps wrapped code aligned under the fence indent while it streams", () => {
	const item = assistant([{ type: "text", text: "```ts\nabcdefghijklmnop" }], { streaming: true });
	expect(frame(renderAlone(item, 12))).toEqual(["", "⠿ ```ts", "    abcdefg", "    hijklmn", "    op", "  ```"]);
});
