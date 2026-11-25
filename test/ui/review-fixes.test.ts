import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Text, TuiMainScreen } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { DARK_THEME } from "../../src/config/theme/builtin.ts";
import { validateThemeJson } from "../../src/config/theme/load.ts";
import { TOKEN_NAMES, tokenRecord } from "../../src/config/theme/tokens.ts";
import { FileReferenceProvider, SlashCommandProvider } from "../../src/ui/dialogs/autocomplete.ts";
import { keyHint } from "../../src/ui/dialogs/dialog-kit.ts";
import { EditorDialog } from "../../src/ui/dialogs/editor-dialog.ts";
import { InputDialog } from "../../src/ui/dialogs/input-dialog.ts";
import { LoginDialog } from "../../src/ui/dialogs/login-dialog.ts";
import { ModelSelector } from "../../src/ui/dialogs/model-selector.ts";
import { SelectDialog } from "../../src/ui/dialogs/select-dialog.ts";
import { SessionSelector } from "../../src/ui/dialogs/session-selector.ts";
import { createUserMessageSelector } from "../../src/ui/dialogs/simple-selectors.ts";
import { TreeSelector } from "../../src/ui/dialogs/tree-selector.ts";
import { ChatMarkdown } from "../../src/ui/markdown/chat-markdown.ts";
import { createKeybindingHints } from "../../src/ui/shared/keybinding-hints.ts";
import type { ToolItem, TranscriptItem } from "../../src/ui/transcript/items.ts";
import { Transcript } from "../../src/ui/transcript/transcript.ts";
import { dialogContext } from "./dialogs/dialog-helpers.ts";
import { darkTheme, frame, TestTerminal } from "./helpers.ts";
import { assistant, ENV, HINTS, harness, TestClock, textResult, tool } from "./transcript-helpers.ts";

/** Escape sequences and control bytes as a hostile model, file or extension would send them. */
const INJECTION = "x\x1b]52;c;ZXZpbA==\x07\x1b[2J\x1b]0;title\x1b\\\x9b31m\x00\x08\x7fy";

/** Output contains no control byte except the SGR sequences the theme emits and the renderer's cursor markers. */
function expectNeutral(rows: readonly string[]): void {
	for (const row of rows) {
		const rest = row.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_pi:[a-z/]+\x07/g, "");
		expect(/[\u0000-\u001f\u007f-\u009f]/.test(rest), JSON.stringify(row)).toBe(false);
	}
}

function hostileItems(): TranscriptItem[] {
	const details = {
		diff: `+1 ${INJECTION}`,
		fullOutputPath: INJECTION,
		truncation: { truncated: true, truncatedBy: "lines", outputLines: 1, totalLines: 2, maxBytes: 10 },
	};
	const result: ToolItem["result"] = {
		content: [
			{ type: "text", text: INJECTION },
			{ type: "image", data: "", mimeType: INJECTION },
		],
		details,
		isError: false,
	};
	const args = {
		command: INJECTION,
		path: INJECTION,
		content: INJECTION,
		pattern: INJECTION,
		action: "fold",
		from: INJECTION,
	};
	return [
		{ kind: "user", id: "u", revision: 1, text: INJECTION },
		assistant(
			[
				{ type: "thinking", thinking: INJECTION },
				{ type: "text", text: INJECTION },
			],
			{ id: "a", thinkingDurationMs: 10 },
		),
		assistant([], { id: "e", stopReason: "error", errorMessage: INJECTION }),
		...["bash", "write", "edit", "context_fold", INJECTION].map((name, index) =>
			tool(name, args, {
				id: `t${index}`,
				status: "success",
				result,
				editPreview: { kind: "error", error: INJECTION },
			}),
		),
		tool("edit", args, { id: "preview", status: "running", editPreview: { kind: "diff", diff: `-1 ${INJECTION}` } }),
		{
			kind: "explore",
			id: "x",
			revision: 1,
			open: false,
			replayed: true,
			entries: [
				{ toolCallId: "r", toolName: "read", args, status: "success" },
				{ toolCallId: "g", toolName: "grep", args, status: "error" },
			],
		},
		{
			kind: "bashMode",
			id: "b",
			revision: 1,
			command: INJECTION,
			excludeFromContext: false,
			status: "error",
			output: INJECTION,
			exitCode: 1,
			cancelled: false,
			fullOutputPath: INJECTION,
		},
		{ kind: "compaction", id: "c", revision: 1, tokensBefore: 1, summary: INJECTION },
		{ kind: "branchSummary", id: "s", revision: 1, summary: INJECTION },
		{ kind: "skill", id: "k", revision: 1, name: INJECTION, content: INJECTION },
		{
			kind: "custom",
			id: "m",
			revision: 1,
			message: {
				role: "custom",
				customType: INJECTION,
				content: [{ type: "text", text: INJECTION }],
				display: true,
				timestamp: 0,
			},
		},
		{ kind: "notice", id: "n", revision: 1, level: "warning", text: INJECTION },
	];
}

describe("R4-01, R4-09: outside text is neutralised where it enters the transcript", () => {
	for (const expanded of [false, true]) {
		it(`no control byte of a model, tool or extension string reaches the rows (${expanded ? "expanded" : "collapsed"})`, () => {
			for (const width of [10, 80]) {
				const { transcript } = harness();
				transcript.setExpanded(expanded);
				for (const item of hostileItems()) transcript.upsert(item);
				expectNeutral(transcript.render(width));
			}
		});
	}

	it("a tool name with escape sequences renders as plain text", () => {
		const { transcript } = harness();
		transcript.upsert(tool(INJECTION, {}, { status: "error", result: textResult("Tool not found", true) }));
		expect(frame(transcript.render(60))[1]).toBe("● X31my Tool not found");
	});
});

describe("R4-02: outside text is neutralised where it enters a dialog or the autocomplete", () => {
	it("file names and command descriptions with control sequences are shown as plain text", async () => {
		const signal = new AbortController().signal;
		const commands = new SlashCommandProvider([
			{ name: `deploy${INJECTION}`, description: INJECTION, argumentHint: INJECTION, source: "skill" },
			{
				name: "env",
				source: "extension",
				getArgumentCompletions: () => [
					{ value: "prod", label: INJECTION, description: INJECTION },
					{ value: INJECTION, label: "bad" },
				],
			},
		]);
		const listed = await commands.getSuggestions(["/"], 0, 1);
		for (const item of listed?.items ?? []) expectNeutral([item.value, item.label, item.description ?? ""]);
		const args = await commands.getSuggestions(["/env "], 0, 5);
		expect(args?.items.map((item) => item.value)).toEqual(["prod"]);
		expectNeutral(args?.items.flatMap((item) => [item.label, item.description ?? ""]) ?? []);

		const files = new FileReferenceProvider(async () => [`src/evil${INJECTION}.ts`, "src/fine.ts"]);
		const found = await files.getSuggestions(["@"], 0, 1, { signal });
		expect(found?.items.map((item) => item.value)).toEqual(["@src/fine.ts"]);
	});

	it("no control byte of extension or session data reaches a dialog's rows", () => {
		const ctx = dialogContext();
		const tui = new TuiMainScreen(new TestTerminal());
		const rows = [
			new SelectDialog(ctx, {
				title: INJECTION,
				description: INJECTION,
				options: [INJECTION],
				onDone: () => undefined,
			}).render(60),
			new InputDialog(ctx, {
				title: INJECTION,
				placeholder: INJECTION,
				description: INJECTION,
				onDone: () => undefined,
			}).render(60),
			new InputDialog(ctx, { title: "t", initialValue: INJECTION, onDone: () => undefined }).render(60),
			new EditorDialog(tui, ctx, {
				title: INJECTION,
				description: INJECTION,
				prefill: INJECTION,
				onDone: () => undefined,
			}).render(60),
			createUserMessageSelector(ctx, {
				messages: [{ entryId: "1", text: INJECTION }],
				onSelect: () => undefined,
				onCancel: () => undefined,
			}).render(60),
			new ModelSelector(ctx, {
				models: [{ provider: INJECTION, id: INJECTION, name: INJECTION, contextWindow: 1, reasoning: false }],
				onSelect: () => undefined,
				onCancel: () => undefined,
			}).render(60),
			new SessionSelector(ctx, {
				currentSessions: [
					{
						path: INJECTION,
						id: "1",
						cwd: INJECTION,
						name: INJECTION,
						created: new Date(0),
						modified: new Date(0),
						messageCount: 1,
						firstMessage: INJECTION,
						allMessagesText: INJECTION,
					},
				],
				now: 0,
				onSelect: () => undefined,
				onCancel: () => undefined,
			}).render(60),
			new TreeSelector(ctx, {
				roots: [
					{
						entry: {
							type: "message",
							id: "u",
							parentId: null,
							timestamp: "2026-01-01T00:00:00Z",
							message: { role: "user", content: INJECTION, timestamp: 0 },
						},
						children: [],
						label: INJECTION,
					},
				],
				currentLeafId: "u",
				onSelect: () => undefined,
				onCancel: () => undefined,
			}).render(60),
		];
		const login = new LoginDialog(ctx, { providerName: INJECTION, hyperlinks: false, onCancel: () => undefined });
		login.showAuth(INJECTION, INJECTION);
		login.showDeviceCode(INJECTION, INJECTION);
		login.showProgress(INJECTION);
		rows.push(login.render(60));
		for (const dialogRows of rows) expectNeutral(dialogRows);
	});
});

describe("R4-05: the transcript renders incrementally", () => {
	function longTranscript(): { transcript: Transcript; clock: TestClock } {
		const result = harness();
		for (let index = 0; index < 15_000; index++) {
			result.transcript.upsert({
				kind: "notice",
				id: `n${index}`,
				revision: 1,
				level: "status",
				text: `notice ${index}`,
			});
		}
		return result;
	}

	it("a streaming delta on top of 30 000 settled rows touches a bounded number of rows", () => {
		const { transcript } = longTranscript();
		expect(transcript.renderIncremental(80).settledRows).toBe(0);
		const before = { ...transcript.stats };
		transcript.upsert(assistant([{ type: "text", text: "hello" }], { id: "s", revision: 1, streaming: true }));
		const first = transcript.renderIncremental(80);
		expect(first.settledRows).toBe(30_000);
		transcript.upsert(assistant([{ type: "text", text: "hello world" }], { id: "s", revision: 2, streaming: true }));
		const second = transcript.renderIncremental(80);
		expect(second.settledRows).toBe(30_000);
		expect(frame(second.tail)).toEqual(["", "⠿ hello world"]);
		expect(transcript.stats.itemRenders - before.itemRenders).toBe(2);
		expect(transcript.stats.rowsWritten - before.rowsWritten).toBe(4);
	});

	it("a shimmer frame touches only the animated tail", () => {
		const { transcript, clock } = longTranscript();
		transcript.upsert({ kind: "compactionProgress", id: "p", revision: 1, reason: "manual", startedAt: 0 });
		transcript.renderIncremental(80);
		const before = transcript.stats.rowsWritten;
		clock.now = 1000;
		const frameRows = transcript.renderIncremental(80);
		expect(frameRows.settledRows).toBe(30_000);
		expect(frameRows.tail).toHaveLength(3);
		expect(transcript.stats.rowsWritten - before).toBe(3);
	});

	it("reports nothing changed when nothing did, and a full replay after invalidate or a width change", () => {
		const { transcript } = harness();
		transcript.upsert({ kind: "notice", id: "a", revision: 1, level: "status", text: "a" });
		transcript.renderIncremental(40);
		expect(transcript.renderIncremental(40)).toEqual({ settledRows: 2, tail: [] });
		transcript.invalidate();
		expect(transcript.renderIncremental(40).settledRows).toBe(0);
		expect(transcript.renderIncremental(41).settledRows).toBe(0);
	});

	it("expanding lowers the settled rows only to the first row that changes", () => {
		const { transcript } = harness();
		transcript.upsert({ kind: "notice", id: "a", revision: 1, level: "status", text: "a" });
		transcript.upsert(tool("bash", { command: "x" }, { id: "t", status: "success", result: textResult("out") }));
		transcript.renderIncremental(40);
		transcript.setExpanded(true);
		const expanded = transcript.renderIncremental(40);
		expect(expanded.settledRows).toBe(2);
		expect(frame(expanded.tail).at(-1)).toBe("  (ctrl+o to collapse)");
		expect([...transcript.render(40).slice(0, 2), ...expanded.tail]).toEqual([...transcript.render(40)]);
	});
});

describe("R4-11: animation stops above the viewport", () => {
	it("a blink edge of an off-screen dot writes nothing", () => {
		const { transcript, clock } = harness();
		transcript.upsert(tool("deploy", {}, { id: "t", status: "running", startedAt: 0 }));
		for (let index = 0; index < 40; index++) {
			transcript.upsert({ kind: "notice", id: `n${index}`, revision: 1, level: "status", text: `${index}` });
		}
		transcript.renderIncremental(60);
		transcript.setFirstVisibleRow(60);
		expect(transcript.animationDemand().blink).toBe(false);
		const renders = transcript.stats.itemRenders;
		clock.blinkOn = false;
		expect(transcript.renderIncremental(60).tail).toEqual([]);
		expect(transcript.stats.itemRenders).toBe(renders);
		transcript.setFirstVisibleRow(0);
		expect(transcript.animationDemand().blink).toBe(true);
		expect(transcript.renderIncremental(60).settledRows).toBe(0);
	});
});

describe("R4-12: clock frames only for rows that show a running time", () => {
	it("a running generic tool blinks but needs no timer wake-ups", () => {
		const { transcript } = harness();
		transcript.upsert(tool("deploy", {}, { status: "running", startedAt: 0 }));
		expect(transcript.animationDemand()).toEqual({ shimmer: false, blink: true, timers: false });
		transcript.upsert(tool("bash", { command: "x" }, { id: "b", status: "running", startedAt: 0 }));
		expect(transcript.animationDemand().timers).toBe(true);
	});
});

describe("R4-06: inline code and links do not stop paragraph caching", () => {
	const theme = darkTheme();

	it("an answer starting with inline code re-parses only its tail while streaming", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		let text = "Run `npm test` first, see [docs](https://x.dev) and ![img](a.png)!\n\n";
		for (let index = 0; index < 50; index++) {
			text += `Paragraph ${index} with \`code\` in it.\n\n`;
			view.render(theme, text.trim(), true, 60);
		}
		view.render(theme, `${text}tail`, true, 60);
		const before = view.stats.chunkRenders;
		view.render(theme, `${text}tail grows`, true, 60);
		expect(view.stats.chunkRenders - before).toBe(1);
	});

	it("chunked rendering equals whole rendering for random paragraph mixes", () => {
		const pieces = [
			"plain words here",
			"with `code [x]` span",
			"an [inline](https://a.b) link",
			"a bare [reference] link",
			"[reference]: https://example.com",
			"| a | b |\n|---|---|\n| 1 | 2 |",
			"- item one\n- item two",
			"> quoted",
			"Heading\n===",
			"<b>html</b> inline",
			"text with ! and > signs",
			"```\ncode block\n```",
		];
		let seed = 7;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed;
		};
		for (let run = 0; run < 60; run++) {
			const parts = Array.from(Array(6).keys(), () => pieces[next() % pieces.length] ?? "");
			const text = parts.join("\n\n");
			const chunked = new ChatMarkdown({ paddingX: 0 });
			const whole = new ChatMarkdown({ paddingX: 0, defaultStyle: () => ({ bgColor: (value) => value }) });
			let growing = "";
			for (const part of parts) {
				growing += `${part}\n\n`;
				chunked.render(theme, growing.trim(), true, 50);
			}
			expect(frame(chunked.render(theme, text, false, 50)), text).toEqual(frame(whole.render(theme, text, false, 50)));
		}
	});
});

describe("R4-07: a throwing extension component does not take the transcript down", () => {
	it("a component that throws while rendering shows a failure line naming the tool and is reported", () => {
		const errors: string[] = [];
		const transcript = new Transcript({
			theme: darkTheme(),
			clock: new TestClock(),
			hints: HINTS,
			env: ENV,
			onRenderError: (error, source) => errors.push(`${source}: ${error.message}`),
		});
		const throwing = {
			render(): string[] {
				throw new Error("boom in render");
			},
			invalidate: () => undefined,
		};
		transcript.upsert({ kind: "notice", id: "before", revision: 1, level: "status", text: "still here" });
		transcript.upsert(
			tool(
				"deploy",
				{},
				{
					status: "success",
					result: textResult("ok"),
					renderers: { renderCall: () => throwing, renderResult: () => throwing },
				},
			),
		);
		transcript.upsert(
			tool(
				"panel",
				{},
				{ id: "self", status: "success", renderers: { renderShell: "self", renderCall: () => throwing } },
			),
		);
		const rows = frame(transcript.render(60));
		expect(rows).toContain(" still here");
		expect(rows).toContain("  deploy renderCall failed: boom in render");
		expect(rows).toContain("  deploy renderResult failed: boom in render");
		expect(rows).toContain("  panel renderCall failed: boom in render");
		expect(errors).toEqual([
			"deploy renderCall: boom in render",
			"deploy renderResult: boom in render",
			"panel renderCall: boom in render",
		]);
	});
});

describe("R4-08: huge results from tools without a built-in look", () => {
	const huge = Array.from(Array(200_000).keys(), (index) => `line ${index}`).join("\n");

	it("a 200 k-line generic result renders collapsed", () => {
		const { transcript } = harness();
		transcript.upsert(tool("fetch", {}, { status: "success", result: textResult(huge) }));
		const collapsed = frame(transcript.render(80));
		expect(collapsed).toHaveLength(12);
		expect(collapsed[1]).toBe("● Fetch line 0");
		expect(collapsed.at(-1)).toBe("  ... (199990 more lines, ctrl+o to expand)");
	});

	it("renders all lines when expanded without overflowing the stack", () => {
		const { transcript } = harness();
		transcript.setExpanded(true);
		transcript.upsert(tool("fetch", {}, { status: "success", result: textResult(huge) }));
		expect(transcript.render(80).length).toBeGreaterThan(200_000);
	});
});

describe("R3-20: custom renderers receive the complete result", () => {
	it("custom tool renderers receive structured content, including null, and usage in partial and final results", () => {
		const seen: AgentToolResult<unknown>[] = [];
		const usage = {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const renderers = {
			renderResult: (result: AgentToolResult<unknown>) => {
				seen.push(result);
				return new Text("r", 0, 0);
			},
		};
		const { transcript } = harness();
		transcript.upsert(
			tool(
				"deploy",
				{},
				{
					status: "running",
					partial: true,
					renderers,
					result: { content: [], isError: false, structuredContent: null, usage },
				},
			),
		);
		transcript.render(40);
		transcript.upsert(
			tool(
				"deploy",
				{},
				{
					revision: 2,
					status: "success",
					renderers,
					result: { content: [], isError: false, structuredContent: { ok: true }, usage },
				},
			),
		);
		transcript.render(40);
		expect(seen.map((result) => [result.structuredContent, result.usage])).toEqual([
			[null, usage],
			[{ ok: true }, usage],
		]);
		expect("structuredContent" in (seen[0] ?? {})).toBe(true);
	});
});

describe("R4-14, R4-15, R4-16", () => {
	it("inherited object properties are not theme variables", () => {
		expect(() =>
			validateThemeJson("t", {
				...DARK_THEME,
				colors: { ...DARK_THEME.colors, text: "constructor", muted: "__proto__" },
			}),
		).toThrow(
			/colors\.muted: variable "__proto__" is not defined in vars[\s\S]*colors\.text: variable "constructor" is not defined in vars/,
		);
	});

	it("dialog hints and transcript hints share one style and one key formatter", () => {
		const ctx = dialogContext();
		const hints = createKeybindingHints(ctx.theme, ctx.keybindings, false);
		expect(keyHint(ctx, "tui.select.cancel", "cancel")).toBe(hints.keyHint("tui.select.cancel", "cancel"));
		expect(ctx.keybindings.keyDisplayText("app.message.dequeue")).toBe(hints.keyDisplayText("app.message.dequeue"));
	});

	it("a token record has a value for every token", () => {
		expect(Object.keys(tokenRecord((token) => token))).toEqual([...TOKEN_NAMES]);
	});
});
