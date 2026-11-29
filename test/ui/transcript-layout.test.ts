import { hyperlink, visibleWidth } from "@notagent-lite/tui";
import { expect, it } from "vitest";
import { ChatMarkdown } from "../../src/ui/markdown/chat-markdown.ts";
import { fitLine } from "../../src/ui/text/layout.ts";
import type { TranscriptItem } from "../../src/ui/transcript/items.ts";
import { Transcript } from "../../src/ui/transcript/transcript.ts";
import { darkTheme, expectExactWidth } from "./helpers.ts";
import { assistant, ENV, HINTS, harness, TestClock, textResult, tool } from "./transcript-helpers.ts";

const wide = "界 👩‍💻 e\u0301";
const outsideRows = [hyperlink(`styled \x1b[1m${wide}\x1b[22m\t${wide}`, "https://example.test/"), "x", ""];
const component = { render: () => outsideRows, invalidate: () => {} };

const items: TranscriptItem[] = [
	{ kind: "user", id: "user", revision: 1, text: `Plain\t**bold** ${wide}\n\nNext` },
	assistant(
		[
			{ type: "thinking", thinking: `Thought ${wide}` },
			{ type: "text", text: `Answer [link](https://example.test/)\n\n${wide}` },
		],
		{ thinkingDurationMs: 1200, stopReason: "length" },
	),
	tool(
		"bash",
		{ command: "printf hello" },
		{ id: "bash-tool", status: "success", result: textResult(`plain\n\n${wide}`) },
	),
	tool("write", { path: "a.ts", content: `const x = "${wide}";` }, { id: "write" }),
	tool(
		"edit",
		{ path: "a.txt", edits: [{ oldText: "old", newText: wide }] },
		{
			id: "edit",
			editPreview: { kind: "diff", diff: `-1 old\n+1 ${wide}` },
		},
	),
	tool("codemode", { code: "return 1;" }, { id: "codemode", status: "success", result: textResult("1") }),
	tool("context_fold", { action: "search", query: "one" }, { id: "fold", status: "success", result: textResult(wide) }),
	tool("external", { query: "word" }, { id: "generic", status: "success", result: textResult(wide) }),
	tool(
		"external",
		{},
		{
			id: "custom-tool",
			status: "success",
			result: textResult("ignored by renderer"),
			renderers: { renderShell: "self", renderCall: () => component, renderResult: () => component },
		},
	),
	tool(
		"external",
		{},
		{
			id: "custom-tool-bordered",
			status: "success",
			result: textResult("ignored by renderer"),
			renderers: { renderCall: () => component, renderResult: () => component },
		},
	),
	{
		kind: "explore",
		id: "explore",
		revision: 1,
		open: false,
		replayed: true,
		entries: [{ toolCallId: "read", toolName: "read", args: { path: "a.txt" }, status: "success" }],
	},
	{
		kind: "bashMode",
		id: "bash-mode",
		revision: 1,
		command: "printf hello",
		excludeFromContext: true,
		status: "error",
		output: wide,
		exitCode: 2,
		cancelled: false,
	},
	{ kind: "compaction", id: "compact", revision: 1, tokensBefore: 3200, tokensAfter: 1200, summary: "A summary" },
	{ kind: "branchSummary", id: "branch", revision: 1, summary: "Went left" },
	{ kind: "skill", id: "skill", revision: 1, name: "Fix", content: "Make it work" },
	{
		kind: "custom",
		id: "custom-default",
		revision: 1,
		message: { role: "custom", customType: "note", content: wide, display: true, timestamp: 0 },
	},
	{
		kind: "custom",
		id: "custom",
		revision: 1,
		message: { role: "custom", customType: "note", content: "", display: true, timestamp: 0 },
		renderer: () => component,
	},
	{ kind: "notice", id: "notice", revision: 1, level: "warning", text: `Long notice: ${wide}` },
	{ kind: "compactionProgress", id: "progress", revision: 1, reason: "manual", startedAt: 0 },
];

it.each([3, 24, 72])("preserves the mixed transcript's exact bytes at width %i", (width) => {
	const transcript = new Transcript({
		theme: darkTheme(),
		clock: new TestClock(),
		hints: HINTS,
		env: { ...ENV, hyperlinks: true },
		markPrompts: true,
	});
	transcript.setExpanded(true);
	for (const item of items) transcript.upsert(item);
	const rows = transcript.render(width);
	expectExactWidth(rows, width);
	// Keep the layout snapshot independent of the current Windows drive in fixture file URLs.
	const bytes = rows.map((row) => JSON.stringify(row)).join("\n");
	expect(
		process.platform === "win32" ? bytes.replace(/file:\/\/\/[A-Z]:\/work\//gi, "file:///work/") : bytes,
	).toMatchSnapshot();
});

it("fits wide and short extension rows at the message and tool boundaries", () => {
	for (const id of ["custom", "custom-tool", "custom-tool-bordered"]) {
		const item = items.find((item) => item.id === id);
		if (!item) throw new Error(`Missing fixture ${id}`);
		const { transcript } = harness();
		transcript.upsert(item);
		const rows = transcript.render(12);
		expectExactWidth(rows, 12);
		expect(rows.some((row) => row.endsWith("x           ") || row.endsWith("  x         "))).toBe(true);
	}
});

it("fits built-in rows at most once per element, including after resize", () => {
	for (const item of items.filter((item) => !["custom", "custom-tool", "custom-tool-bordered"].includes(item.id))) {
		const { transcript } = harness({ hyperlinks: true });
		transcript.setExpanded(true);
		transcript.upsert(item);
		for (const width of [72, 24, 3]) {
			const before = transcript.stats.rowMeasurements;
			const rows = transcript.render(width);
			expect(transcript.stats.rowMeasurements - before, item.id).toBeLessThanOrEqual(rows.length);
			expectExactWidth(rows, width);
		}
	}
});

it.each([
	{ shape: "completed paragraphs", text: "A settled paragraph.\n\nThe tail", tailRow: 2 },
	{ shape: "completed lines in an open fence", text: "```ts\nconst a = 1;\nconst b = 2", tailRow: 2 },
])("retains the row strings of $shape when the open tail changes", ({ text, tailRow }) => {
	const markdown = new ChatMarkdown({ paddingX: 0 });
	const theme = darkTheme();
	const first = [...markdown.renderRows(theme, text, true, 48)];
	const next = markdown.renderRows(theme, `${text} grows`, true, 48);
	expect(next.slice(0, tailRow)).toEqual(first.slice(0, tailRow));
	expect(next[tailRow]).not.toBe(first[tailRow]);
});

it.each(["text", "thinking"] as const)("fits only the changed row of a 50,000-character streaming %s block", (kind) => {
	const { transcript } = harness();
	transcript.setExpanded(true);
	const paragraph = "A settled paragraph with plain words and a short final line.\n\n";
	const settled = paragraph.repeat(Math.floor(49_999 / paragraph.length));
	const text = settled.padEnd(50_000, "x");
	expect(text.length).toBe(50_000);
	const update = (next: string, revision: number) =>
		transcript.upsert(
			assistant([kind === "text" ? { type: "text", text: next } : { type: "thinking", thinking: next }], {
				revision,
				streaming: true,
			}),
		);
	update(text, 1);
	const rows = transcript.render(80);
	expect(rows.length).toBeGreaterThan(1_000);
	const before = transcript.stats.rowMeasurements;
	update(`${text}!`, 2);
	const next = transcript.render(80);
	const changed = next.filter((row, index) => row !== rows[index]).length;
	expect(changed).toBe(1);
	expect(transcript.stats.rowMeasurements - before).toBe(1);
	const beforeResize = transcript.stats.rowMeasurements;
	const resized = transcript.render(64);
	expect(transcript.stats.rowMeasurements - beforeResize).toBe(resized.length - 1);
	expectExactWidth(resized, 64);
});

it("pads the clipped visible grapheme when styling splits the grapheme", () => {
	const split = "👩\x1b[1m‍💻xxxx";
	const fitted = fitLine(split, 4);
	expect(fitted).toBe("👩\x1b[1m‍💻\x1b[0m  ");
	expect(visibleWidth(fitted)).toBe(4);
});

it("clips a tab and combining sequence that overflows the renderer's width", () => {
	const { transcript } = harness();
	transcript.upsert({
		kind: "custom",
		id: "tab",
		revision: 1,
		message: { role: "custom", customType: "tab", content: "", display: true, timestamp: 0 },
		renderer: () => ({ render: () => ["\t‍ा​💻"], invalidate: () => {} }),
	});
	expectExactWidth(transcript.render(3), 3);
});

it("fits only the visible rows of a collapsed shell command", () => {
	const { transcript } = harness();
	transcript.upsert({
		kind: "bashMode",
		id: "collapsed",
		revision: 1,
		command: "printf hello",
		excludeFromContext: false,
		status: "success",
		output: "abcdefghij".repeat(400),
		cancelled: false,
	});
	const rows = transcript.render(24);
	expect(transcript.stats.rowMeasurements).toBe(rows.length - 1);
	expectExactWidth(rows, 24);
});
