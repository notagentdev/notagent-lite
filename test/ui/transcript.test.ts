import { Text } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { exploreTotals, isExploreSettled } from "../../src/ui/transcript/explore-block.ts";
import type { ExploreItem, TranscriptItem } from "../../src/ui/transcript/items.ts";
import { Transcript } from "../../src/ui/transcript/transcript.ts";
import { darkTheme, expectExactWidth, frame, WIDTHS } from "./helpers.ts";
import { assistant, ENV, HINTS, harness, TestClock, textResult, tool } from "./transcript-helpers.ts";

const note = (id: string, revision = 1, text = id): TranscriptItem => ({
	kind: "notice",
	id,
	revision,
	level: "status",
	text,
});

it.each([
	{ open: true, replayed: false, status: "success", settled: false },
	{ open: false, replayed: false, status: "success", settled: true },
	{ open: true, replayed: true, status: "success", settled: true },
	{ open: false, replayed: false, status: "running", settled: false },
	{ open: false, replayed: false, status: "queued", settled: false },
] as const)("shares the exploration settled rule for $status (open $open, replayed $replayed)", (state) => {
	const { transcript } = harness();
	const item: ExploreItem = {
		kind: "explore",
		id: "group",
		revision: 1,
		open: state.open,
		replayed: state.replayed,
		entries: [{ toolCallId: "read", toolName: "read", args: {}, status: state.status }],
	};
	for (const group of [item, { ...item, revision: 2, totals: exploreTotals(item) }]) {
		transcript.upsert(group);
		expect(transcript.isSettled(group.id)).toBe(isExploreSettled(group));
		expect(transcript.isSettled(group.id)).toBe(state.settled);
	}
});

describe("composition", () => {
	it("separates elements by exactly one blank row; the first user message has none", () => {
		const { transcript } = harness();
		transcript.upsert({ kind: "user", id: "u1", revision: 1, text: "hi" });
		transcript.upsert(assistant([{ type: "text", text: "hello" }], { id: "a1" }));
		transcript.upsert({ kind: "user", id: "u2", revision: 1, text: "again" });
		expect(frame(transcript.render(30))).toEqual(["❯ hi", "", "⠿ hello", "", "❯ again"]);
	});

	it("reproduces the complete example of the specification", () => {
		const { transcript } = harness();
		const items: TranscriptItem[] = [
			{ kind: "user", id: "u", revision: 1, text: "fix the failing test" },
			assistant(
				[
					{ type: "thinking", thinking: "look at the parser" },
					{ type: "text", text: "I'll look at the parser test first." },
					{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				],
				{ id: "a1", thinkingDurationMs: 4000 },
			),
			{
				kind: "explore",
				id: "e",
				revision: 1,
				open: false,
				replayed: false,
				durationMs: 1100,
				entries: [
					{
						toolCallId: "c1",
						toolName: "read",
						args: { path: "src/parser.rs", offset: 1, limit: 200 },
						status: "success",
					},
					{ toolCallId: "c2", toolName: "grep", args: { pattern: "fn parse" }, status: "success" },
				],
			},
			tool(
				"edit",
				{ path: "src/parser.rs", edits: [{ oldText: "    let x = 1;\n", newText: "    let x = 2;\n" }] },
				{
					id: "t1",
					status: "success",
					result: {
						content: [],
						isError: false,
						details: { diff: " 10 fn parse() {\n-11     let x = 1;\n+11     let x = 2;\n 12 }" },
					},
				},
			),
			tool(
				"bash",
				{ command: "cargo test" },
				{ id: "t2", status: "success", durationMs: 2000, result: textResult("test result: ok. 3 passed; 0 failed") },
			),
			assistant([{ type: "text", text: "Fixed: the off-by-one in `parse`." }], { id: "a2" }),
		];
		for (const item of items) transcript.upsert(item);
		expect(frame(transcript.render(60))).toEqual([
			"❯ fix the failing test",
			"",
			"* Thought (4s) (ctrl+o to expand)",
			"",
			"⠿ I'll look at the parser test first.",
			"",
			"● Explored (1s)",
			"  Read parser.rs L1-200",
			"  Searched text fn parse",
			"  1 search, 1 read",
			"",
			"● Edit (src/parser.rs) +1 -1",
			"   10 fn parse() {",
			"  -11     let x = 1;",
			"  +11     let x = 2;",
			"   12 }",
			"",
			"● Bash ($ cargo test)",
			"  test result: ok. 3 passed; 0 failed",
			"  (2s)",
			"",
			"⠿ Fixed: the off-by-one in parse.",
		]);
	});

	it("removes elements and re-assembles from there", () => {
		const { transcript } = harness();
		transcript.upsert(note("a"));
		transcript.upsert(note("b"));
		transcript.upsert(note("c"));
		transcript.render(20);
		transcript.remove("b");
		expect(frame(transcript.render(20))).toEqual(["", " a", "", " c"]);
		transcript.clear();
		expect(transcript.render(20)).toEqual([]);
	});
});

describe("rendering cost", () => {
	it("does not re-render a finalized element when another element changes", () => {
		const { transcript } = harness();
		transcript.upsert(note("a"));
		transcript.upsert(note("b"));
		transcript.upsert(note("c"));
		transcript.render(40);
		expect(transcript.stats.itemRenders).toBe(3);
		transcript.upsert(note("b", 2, "b2"));
		expect(frame(transcript.render(40))).toEqual(["", " a", "", " b2", "", " c"]);
		expect(transcript.stats.itemRenders).toBe(4);
	});

	it("renders one element when appending to a transcript of 1000 elements", () => {
		const { transcript } = harness();
		for (let index = 0; index < 1000; index++) transcript.upsert(note(`n${index}`));
		transcript.render(80);
		const before = transcript.stats.itemRenders;
		transcript.upsert(note("new"));
		const rows = transcript.render(80);
		expect(transcript.stats.itemRenders - before).toBe(1);
		expect(rows).toHaveLength(2002);
	});

	it("re-renders only the open tail while a message streams", () => {
		const { transcript } = harness();
		for (let index = 0; index < 50; index++) transcript.upsert(note(`n${index}`));
		let text = "";
		for (let revision = 1; revision <= 20; revision++) {
			text += `word${revision} `;
			transcript.upsert(assistant([{ type: "text", text }], { id: "s", revision, streaming: true }));
			transcript.render(80);
		}
		expect(transcript.stats.itemRenders).toBe(50 + 20);
	});

	it("returns the same rows without work when nothing changed, and ignores repeated revisions", () => {
		const { transcript } = harness();
		transcript.upsert(note("a"));
		const first = transcript.render(40);
		transcript.upsert(note("a"));
		expect(transcript.render(40)).toBe(first);
		expect(transcript.stats.compositions).toBe(1);
	});

	it("re-renders an animated element only when its blink phase or second changes", () => {
		const { transcript, clock } = harness();
		transcript.upsert(note("static"));
		transcript.upsert(tool("bash", { command: "x" }, { status: "running", startedAt: 0 }));
		transcript.render(40);
		clock.now = 100;
		transcript.render(40);
		expect(transcript.stats.itemRenders).toBe(2);
		clock.blinkOn = false;
		expect(frame(transcript.render(40))[3]).toBe("  Bash ($ x) [0s / 10m]");
		expect(transcript.stats.itemRenders).toBe(3);
		clock.now = 1000;
		expect(frame(transcript.render(40))[3]).toBe("  Bash ($ x) [1s / 10m]");
		expect(transcript.stats.itemRenders).toBe(4);
	});

	it("re-renders everything for a new width, theme or expansion", () => {
		const { transcript } = harness();
		transcript.upsert(note("a"));
		transcript.upsert(note("b"));
		transcript.render(40);
		transcript.render(41);
		expect(transcript.stats.itemRenders).toBe(4);
		transcript.setExpanded(true);
		transcript.render(41);
		expect(transcript.stats.itemRenders).toBe(6);
		transcript.setTheme(darkTheme());
		transcript.render(41);
		expect(transcript.stats.itemRenders).toBe(8);
	});
});

describe("animation demand", () => {
	it("asks for blink and clock frames only while something runs", () => {
		const { transcript } = harness();
		transcript.upsert(note("a"));
		expect(transcript.animationDemand()).toEqual({ shimmer: false, blink: false, timers: false });
		transcript.upsert(tool("bash", { command: "x" }, { status: "running", startedAt: 0 }));
		expect(transcript.animationDemand()).toEqual({ shimmer: false, blink: true, timers: true });
		transcript.upsert(tool("bash", { command: "x" }, { revision: 2, status: "success" }));
		expect(transcript.animationDemand()).toEqual({ shimmer: false, blink: false, timers: false });
		transcript.upsert({ kind: "compactionProgress", id: "p", revision: 1, reason: "manual", startedAt: 0 });
		expect(transcript.animationDemand()).toEqual({ shimmer: true, blink: false, timers: true });
	});
});

describe("extension invalidation", () => {
	it("redraws the element and notifies the host when a renderer invalidates", () => {
		let notified = 0;
		let label = "first";
		let invalidate: (() => void) | undefined;
		const transcript = new Transcript({
			theme: darkTheme(),
			clock: new TestClock(),
			hints: HINTS,
			env: ENV,
			onInvalidate: () => notified++,
		});
		transcript.upsert(
			tool(
				"deploy",
				{},
				{
					renderers: {
						renderCall: (args, theme, context) => {
							invalidate = context.invalidate;
							return new Text(label, 0, 0);
						},
					},
				},
			),
		);
		expect(frame(transcript.render(40))[1]).toBe("● Deploy (first)");
		label = "second";
		invalidate?.();
		expect(notified).toBe(1);
		expect(frame(transcript.render(40))[1]).toBe("● Deploy (second)");
	});
});

describe("width", () => {
	const wide = "漢字🙂 wide \x1b[31mstyled\x1b[0m text that is long enough to wrap several times";
	const items: TranscriptItem[] = [
		{ kind: "user", id: "u", revision: 1, text: wide },
		assistant(
			[
				{ type: "thinking", thinking: wide },
				{ type: "text", text: `# ${wide}\n\n- ${wide}\n\n\`\`\`ts\nconst a = "${wide}";\n\`\`\`` },
			],
			{
				id: "a",
				thinkingDurationMs: 1000,
			},
		),
		tool(
			"bash",
			{ command: wide },
			{ id: "b", status: "running", startedAt: 0, partial: true, result: textResult(wide) },
		),
		tool("write", { path: `/tmp/${wide}.ts`, content: `${wide}\n${wide}` }, { id: "w", status: "success" }),
		tool(
			"edit",
			{ path: "a.ts", edits: [] },
			{ id: "d", status: "running", editPreview: { kind: "diff", diff: `-1 ${wide}\n+1 ${wide}x` } },
		),
		tool("custom", { a: wide }, { id: "g", status: "success", result: textResult(wide) }),
		{
			kind: "explore",
			id: "e",
			revision: 1,
			open: true,
			replayed: false,
			startedAt: 0,
			entries: [{ toolCallId: "r", toolName: "read", args: { path: wide }, status: "running" }],
		},
		{
			kind: "bashMode",
			id: "m",
			revision: 1,
			command: wide,
			excludeFromContext: false,
			status: "error",
			output: wide,
			exitCode: 2,
			cancelled: false,
		},
		{ kind: "compaction", id: "c", revision: 1, tokensBefore: 1, summary: wide },
		{ kind: "skill", id: "s", revision: 1, name: wide, content: wide },
		{ kind: "notice", id: "n", revision: 1, level: "error", text: wide },
		{ kind: "compactionProgress", id: "p", revision: 1, reason: "overflow", startedAt: 0 },
	];

	for (const expanded of [false, true]) {
		it(`fits every element to widths 1-200 (${expanded ? "expanded" : "collapsed"})`, () => {
			for (const width of WIDTHS) {
				const { transcript } = harness();
				transcript.setExpanded(expanded);
				for (const item of items) transcript.upsert(item);
				expectExactWidth(transcript.render(width), width);
			}
		});
	}
});

it("Updates one entry in a large collapsed exploration without sanitizing completed entries again", async () => {
	const { harness } = await import("./transcript-helpers.ts");
	const { transcript } = harness();
	const entries = Array.from({ length: 20_000 }, (value) => ({
		toolCallId: String(value),
		toolName: "read" as const,
		args: { path: `earlier-${value}.txt` },
		status: "success" as const,
	}));
	const item = {
		kind: "explore" as const,
		id: "long-exploration",
		revision: 1,
		entries,
		open: true,
		replayed: false,
		totals: { reads: 20_000, listings: 0, searches: 0, failed: 0, queued: 0, running: 0 },
	};
	transcript.updateExplore(item, new Set());
	transcript.render(80);
	const before = transcript.stats.exploreEntriesUpdated;
	const last = entries.at(-1);
	if (!last) throw new Error("Expected an exploration entry");
	entries[entries.length - 1] = { ...last, args: { path: "updated-tail.txt" } };
	transcript.updateExplore({ ...item, revision: 2 }, new Set([entries.length - 1]));
	expect(transcript.render(80).join("\n")).toContain("updated-tail.txt");
	expect(transcript.stats.exploreEntriesUpdated - before).toBe(1);
});

describe("regular scrollback replay", () => {
	it("renders only enough of a 10,000-element transcript to exceed the budget, including after a width change", () => {
		const { transcript } = harness();
		for (let index = 0; index < 10_000; index++) transcript.upsert(note(`row-${index}`));

		transcript.replayRecent(80, 1000);
		const initial = transcript.render(80);
		expect(initial).toHaveLength(1000);
		expect(initial[0]).toContain("Earlier messages");
		expect(initial.at(-1)).toContain("row-9999");
		expect(transcript.stats.itemRenders).toBe(501);

		transcript.replayRecent(60, 1000);
		expect(transcript.render(60)).toHaveLength(1000);
		expect(transcript.stats.itemRenders).toBe(1002);
		expectExactWidth(transcript.render(60), 60);
	});

	it("keeps omitted edits in the source and lets the current document grow until the next replay", () => {
		const { transcript } = harness();
		for (const id of ["original", "middle", "latest"]) transcript.upsert(note(id));
		transcript.replayRecent(60, 4);
		const initial = transcript.render(60);
		const renders = transcript.stats.itemRenders;
		transcript.upsert(note("original", 2, "updated earlier message"));
		expect(transcript.renderIncremental(60)).toEqual({ settledRows: initial.length, tail: [] });
		expect(transcript.stats.itemRenders).toBe(renders);

		transcript.upsert(note("append"));
		expect(transcript.render(60)).toHaveLength(6);
		transcript.remove("middle");
		expect(frame(transcript.render(60)).slice(-4)).toEqual(["", " latest", "", " append"]);
		transcript.replayRecent(60, 0);
		expect(frame(transcript.render(60))).toEqual(["", " updated earlier message", "", " latest", "", " append"]);
	});

	it("adds a notice only when rows were omitted, including a one-row budget", () => {
		const { transcript } = harness();
		transcript.upsert(note("first"));
		transcript.upsert(note("second"));
		transcript.replayRecent(60, 4);
		expect(frame(transcript.render(60))).toEqual(["", " first", "", " second"]);
		transcript.replayRecent(60, 1);
		expect(frame(transcript.render(60))).toEqual(["Earlier messages: --tui-mode fullscreen"]);
	});

	it("rebuilds once while a message streams and continues from the retained prefix", () => {
		const { transcript } = harness();
		for (let index = 0; index < 20; index++) transcript.upsert(note(`old-${index}`));
		transcript.upsert(assistant([{ type: "text", text: "partial" }], { streaming: true }));
		transcript.replayRecent(72, 10);
		expect(transcript.render(72).at(-1)).toContain("partial");
		transcript.replayRecent(60, 10);
		expect(transcript.render(60).at(-1)).toContain("partial");
		transcript.upsert(assistant([{ type: "text", text: "partial and complete" }], { revision: 2 }));
		const diff = transcript.renderIncremental(60);
		expect(diff.settledRows).toBeGreaterThan(0);
		expect(diff.tail.at(-1)).toContain("partial and complete");
		expect(transcript.render(60)).toHaveLength(10);
	});

	it.each([
		["Kitty", ["\x1b_Ga=T,r=3,i=41;AAAA\x1b\\", "", ""]],
		["iTerm2", ["", "", "\x1b[2A\x1b]1337;File=inline=1;width=2:AAAA\x07"]],
	] as const)("keeps %s image reservations whole at the cut", (_protocol, imageRows) => {
		const { transcript } = harness();
		transcript.upsert(note("earlier"));
		transcript.upsert({
			kind: "custom",
			id: "image",
			revision: 1,
			message: { role: "custom", customType: "image", content: "", display: true, timestamp: 0 },
			renderer: () => ({ render: () => [...imageRows, "after image"], invalidate() {} }),
		});
		transcript.replayRecent(60, 5);
		expect(transcript.render(60).some((line) => line.includes("AAAA"))).toBe(true);
		transcript.replayRecent(60, 4);
		expect(frame(transcript.render(60))).toEqual(["Earlier messages: --tui-mode fullscreen", "after image"]);
	});
});
