import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Text } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import type { BashModeItem, ExploreEntry, ExploreItem } from "../../src/ui/transcript/items.ts";
import { fixture } from "../core/fixture.ts";
import { darkTheme, frame } from "./helpers.ts";
import { ENV, renderAlone, textResult, tool } from "./transcript-helpers.ts";

const theme = darkTheme();
const TEST_OUTPUT = Array.from(Array(37).keys(), (index) => `line ${index + 1}`)
	.concat([
		" Test Files  4 passed (4)",
		"      Tests  31 passed (31)",
		"   Start at  10:02:11",
		"   Duration  1.84s",
		"Done.",
	])
	.join("\n");

describe("then_run", () => {
	it.each(["edit", "write"])("shows the command and its output below the change of %s", (name) => {
		const result = {
			isError: false,
			details: { thenRun: { details: undefined, isError: false } },
			content: [
				{ type: "text" as const, text: "Changed.\n\nthen_run:" },
				{ type: "text" as const, text: "4 tests passed" },
			],
		};
		const item = tool(name, { path: "a.ts", then_run: "npm test" }, { status: "success", result });
		const rows = frame(renderAlone(item, 60)).map((row) => row.trim());
		expect(rows).toContain("$ npm test");
		expect(rows).toContain("4 tests passed");
		expect(rows.join("\n")).not.toContain("then_run");
	});
});

it.each(["constructor", "x.constructor", "src/a.toString", "b.__proto__"])("draws a write to the file %s", (path) => {
	const item = tool("write", { path, content: "one line" }, { status: "success", result: textResult("ok") });
	expect(frame(renderAlone(item, 60)).join("\n")).toContain("one line");
});

describe("bash tool", () => {
	it("keeps the indent of the first output line", () => {
		const table = "\n   \n      12 a.ts\n     345 b.ts\n     357 total\n\n";
		const item = tool("bash", { command: "wc -l *.ts" }, { status: "success", result: textResult(table) });
		const rows = frame(renderAlone(item, 60)).map((row) => row.trimEnd());
		const first = rows.findIndex((row) => row.endsWith("12 a.ts"));
		expect(rows[first]?.indexOf("12 a.ts")).toBe((rows[first + 1]?.indexOf("345 b.ts") ?? 0) + 1);
		// The empty lines before it are gone.
		expect(rows[first - 1]).toContain("wc -l");
	});

	it("shows the files that changed with their diffs under the output", () => {
		const long = Array.from({ length: 12 }, (...[, index]) => `+${String(index + 1).padStart(2)} x`).join("\n");
		const fileChanges = {
			files: [
				{ path: "/work/src/a.ts", status: "modified", added: 1, removed: 1, diff: "-1 old\n+1 new" },
				{ path: "/home/dev/other.bin", status: "created" },
				{ path: "/work/b.txt", status: "created", added: 12, removed: 0, diff: long },
			],
			moreFiles: 1,
			shared: true,
		};
		const item = tool(
			"bash",
			{ command: "x" },
			{ status: "success", result: textResult("ok", false, { fileChanges }) },
		);
		const collapsed = renderAlone(item, 90);
		const rows = frame(collapsed).map((row) => row.trimEnd());
		expect(rows.slice(1, 9)).toEqual([
			"● Bash ($ x)",
			"  ok",
			`  Updated ${join("src", "a.ts")} +1 -1`,
			"  -1 old",
			"  +1 new",
			"  Created ~/other.bin (binary)",
			"  Created b.txt +12",
			"  + 1 x",
		]);
		expect(rows.slice(-3)).toEqual([
			"  ... (2 more lines, ctrl+o to expand)",
			"  ... and 1 more file",
			"  (another command ran at the same time, so some changes may be its own)",
		]);
		expect(collapsed[3]).toContain(theme.fg("toolDiffAdded", "+1"));
		expect(frame(renderAlone(item, 90, { expanded: true })).join("\n")).toContain("+12 x");
	});

	it("lists only the files after a git step until it is expanded", () => {
		const fileChanges = {
			files: [{ path: "/work/a.ts", status: "modified", added: 1, removed: 1, diff: "-1 old\n+1 new" }],
			gitStep: true,
		};
		const item = tool(
			"bash",
			{ command: "x" },
			{ status: "success", result: textResult("ok", false, { fileChanges }) },
		);
		expect(frame(renderAlone(item, 90)).slice(3)).toEqual([
			"  Updated a.ts +1 -1",
			"  (a git step in this command can move the working tree, so these may not be edits)",
			"  (diffs hidden, ctrl+o to expand)",
		]);
		expect(frame(renderAlone(item, 90, { expanded: true })).join("\n")).toContain("+1 new");
	});

	it("cuts a script in the command after two lines until it is expanded", () => {
		const item = tool("bash", { command: "python3 - <<'E'\nimport re\nprint(1)\nE" }, { status: "success" });
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Bash ($ python3 - <<'E')", "  import re…"]);
		expect(frame(renderAlone(item, 60, { expanded: true })).join("\n")).toContain("print(1)");
	});

	it("ignores malformed file changes in restored details", () => {
		const item = tool(
			"bash",
			{ command: "x" },
			{ status: "success", result: textResult("ok", false, { fileChanges: { files: [{ path: 1 }] } }) },
		);
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Bash ($ x)", "  ok"]);
	});

	it("shows a queued call with a static dim dot", () => {
		const rows = renderAlone(tool("bash", { command: "npm test" }), 60);
		expect(frame(rows)).toEqual(["", "● Bash ($ npm test)"]);
		expect(rows[1]?.startsWith(theme.fg("dim", "●"))).toBe(true);
		expect(rows[1]).toContain(theme.fg("dim", "("));
	});

	it("shows a running call with [E / T], its output so far and the live time", () => {
		const item = tool(
			"bash",
			{ command: "npm test" },
			{
				status: "running",
				startedAt: 0,
				partial: true,
				result: textResult("> demo@1.0.0 test\n> vitest run"),
			},
		);
		const rows = renderAlone(item, 60, { now: 3000 });
		expect(frame(rows)).toEqual([
			"",
			"● Bash ($ npm test) [3s / 10m]",
			"  > demo@1.0.0 test",
			"  > vitest run",
			"  (3s)",
		]);
		expect(rows[1]).toContain(theme.fg("muted", "[3s / 10m]"));
		expect(rows[2]).toContain(theme.getFgAnsi("toolOutput"));
	});

	it("blinks the running dot: a space during the hidden half", () => {
		const item = tool("bash", { command: "npm test" }, { status: "running", startedAt: 0 });
		expect(frame(renderAlone(item, 60, { blinkOn: false }))[1]).toBe("  Bash ($ npm test) [0s / 10m]");
	});

	it("collapses long output to the last five lines with a hint", () => {
		const item = tool(
			"bash",
			{ command: "npm test" },
			{ status: "success", durationMs: 4000, result: textResult(TEST_OUTPUT) },
		);
		const rows = renderAlone(item, 60);
		expect(frame(rows)).toEqual([
			"",
			"● Bash ($ npm test)",
			"  ... (37 earlier lines, ctrl+o to expand)",
			"   Test Files  4 passed (4)",
			"        Tests  31 passed (31)",
			"     Start at  10:02:11",
			"     Duration  1.84s",
			"  Done.",
			"  (4s)",
		]);
		expect(rows[1]?.startsWith(theme.fg("success", "●"))).toBe(true);
		expect(rows[2]).toContain(theme.fg("dim", "ctrl+o"));
	});

	it("shows all lines and the collapse hint when expanded", () => {
		const item = tool(
			"bash",
			{ command: "npm test" },
			{ status: "success", durationMs: 4000, result: textResult(TEST_OUTPUT) },
		);
		const lines = frame(renderAlone(item, 60, { expanded: true }));
		expect(lines).toHaveLength(2 + 42 + 2);
		expect(lines.slice(-2)).toEqual(["  (4s)", "  (ctrl+o to collapse)"]);
	});

	it("keeps toolOutput for a failed command and colours only the dot", () => {
		const item = tool(
			"bash",
			{ command: "false" },
			{ status: "error", durationMs: 850, result: textResult("nope", true) },
		);
		const rows = renderAlone(item, 60);
		expect(frame(rows)).toEqual(["", "● Bash ($ false)", "  nope", "  (850ms)"]);
		expect(rows[1]?.startsWith(theme.fg("error", "●"))).toBe(true);
		expect(rows[2]).toContain(theme.getFgAnsi("toolOutput"));
	});

	it("warns about tool-side truncation", () => {
		const details = {
			fullOutputPath: "/tmp/out.log",
			truncation: { truncated: true, truncatedBy: "lines", outputLines: 2000, totalLines: 5000, maxBytes: 51200 },
		};
		const item = tool(
			"bash",
			{ command: "x" },
			{ status: "success", durationMs: 1000, result: textResult("tail", false, details) },
		);
		expect(frame(renderAlone(item, 90))).toContain(
			"  [Full output: /tmp/out.log. Truncated: showing 2000 of 5000 lines]",
		);
	});

	it.each([false, true])("pins the legacy truncation notice below collapsed output when isError is %s", (isError) => {
		const fullOutputPath = `/tmp/${"a".repeat(150)}-end.log`;
		const tail = "first\nsecond\nthird\nfourth\nfifth\nsixth";
		const details = {
			fullOutputPath,
			truncation: {
				content: tail,
				truncated: true,
				truncatedBy: "lines",
				outputLines: 6,
				totalLines: 9,
				maxBytes: 51200,
			},
		};
		const notice = `[Showing lines 4-9 of 9. Full output: ${fullOutputPath}]`;
		const status = "Command exited with code 1";
		const item = tool(
			"bash",
			{ command: "x" },
			{
				status: isError ? "error" : "success",
				result: textResult(`${tail}\n\n${notice}${isError ? `\n\n${status}` : ""}`, isError, details),
			},
		);
		const rows = frame(renderAlone(item, 40));
		const screen = rows.join("\n");
		expect(screen).toContain("earlier lines");
		expect(screen).not.toContain("first");
		expect(screen).toContain("sixth");
		const warningRow = rows.findIndex((row) => row.includes("Showing lines 4-9 of 9"));
		expect(warningRow).toBeGreaterThan(rows.findIndex((row) => row.includes("sixth")));
		expect(
			rows
				.slice(warningRow)
				.map((row) => row.trim())
				.join(""),
		).toContain(`${fullOutputPath}]`);
		expect(screen.match(/Showing lines/g)).toHaveLength(1);
		if (isError) expect(rows.findIndex((row) => row.includes(status))).toBeLessThan(warningRow);
	});

	it("treats notice-shaped stdout as command output", () => {
		const stdout = "[Showing lines 3-3 of 3. Full output: example]";
		const notice = "[Showing lines 3-3 of 3. Full output: /tmp/out.log]";
		const result = {
			content: [
				{ type: "text" as const, text: stdout },
				{ type: "text" as const, text: notice },
			],
			details: { truncationNoticeIndex: 1 },
			isError: false,
		};
		const rows = renderAlone(tool("bash", { command: "x" }, { result }), 90);
		expect(rows[2]).toContain(theme.fg("toolOutput", stdout));
		expect(rows[3]).toContain(theme.fg("warning", notice));
	});

	it.each([
		{ name: "success", action: "", status: undefined },
		{ name: "exit code 1", action: "process.exitCode = 1", status: "Command exited with code 1" },
		{ name: "timeout", action: "setInterval(() => {}, 1000)", status: "Command timed out after 1 seconds" },
		{ name: "abort", action: 'setInterval(() => process.stdout.write("row\\n"), 100)', status: "Command aborted" },
	])(
		"renders one truncation notice and preserves command status on $name",
		async ({ name, action, status }) => {
			const command = `process.stdout.write("row\\n".repeat(2500)); ${action}`;
			const { runtime } = await fixture([
				fauxAssistantMessage(fauxToolCall("bash", { command, ...(name === "timeout" ? { timeout: 1 } : {}) })),
				fauxAssistantMessage("Done."),
			]);
			let path: string | undefined;
			let abort: Promise<void> | undefined;
			runtime.subscribe((event) => {
				if (event.type !== "tool_execution_update") return;
				const details = event.partialResult?.details;
				if (typeof details?.fullOutputPath !== "string") return;
				path = details.fullOutputPath;
				if (name === "abort") abort ??= runtime.abort();
			});
			try {
				await runtime.prompt("Run the command");
				await abort;
				const result = runtime.messages.find((message) => message.role === "toolResult");
				if (!result) throw new Error("Missing journaled shell result");
				const details = result.details;
				if (
					details &&
					typeof details === "object" &&
					"fullOutputPath" in details &&
					typeof details.fullOutputPath === "string"
				) {
					path ??= details.fullOutputPath;
				}
				expect(details).toMatchObject({ fullOutputPath: expect.any(String), truncation: { truncated: true } });
				if (name === "abort") expect(result.details).toMatchObject({ aborted: true });
				const item = tool("bash", { command }, { status: status ? "error" : "success", result });
				const screen = frame(renderAlone(item, 200)).join("\n");
				expect(screen.match(/Full output:/g)).toHaveLength(1);
				if (status) expect(screen).toContain(status);
			} finally {
				if (path) await unlink(path);
			}
		},
		10000,
	);

	it("uses the call's own timeout, and shows only the elapsed time without one", () => {
		const own = tool("bash", { command: "x", timeout: 90 }, { status: "running", startedAt: 0 });
		expect(frame(renderAlone(own, 60, { now: 2000 }))[1]).toBe("● Bash ($ x) [2s / 1m 30s]");
		const none = tool("bash", { command: "x" }, { status: "running", startedAt: 0 });
		expect(frame(renderAlone(none, 60, { now: 2000, env: { defaultBashTimeoutSeconds: undefined } }))[1]).toBe(
			"● Bash ($ x) [2s]",
		);
	});

	it("marks empty and invalid commands", () => {
		expect(frame(renderAlone(tool("bash", { command: "" }), 40))[1]).toBe("● Bash (...)");
		expect(frame(renderAlone(tool("bash", { command: 3 }), 40))[1]).toBe("● Bash ([invalid arg])");
	});

	it("draws powershell the same way", () => {
		expect(frame(renderAlone(tool("powershell", { command: "Get-Item ." }), 60))).toEqual([
			"",
			"● Powershell ($ Get-Item .)",
		]);
	});
});

describe("write tool", () => {
	it("previews the content as washed added rows with the line count", () => {
		const item = tool("write", { path: "/tmp/sample.py", content: "a = 1\nb = 2\n" }, { status: "success" });
		const rows = renderAlone(item, 60);
		expect(frame(rows)).toEqual(["", "● Write (/tmp/sample.py) +2", "  +1 a = 1", "  +2 b = 2", "  Added 2 lines"]);
		expect(rows[1]).toContain(theme.fg("toolDiffAdded", "+2"));
		expect(rows[2]).toContain(theme.getBgAnsi("toolDiffAddedBg"));
		expect(rows[2]).toContain(theme.fg("toolDiffAdded", "+1"));
		expect(rows[4]).toContain(theme.fg("muted", "Added 2 lines"));
	});

	it("stops the wash at the call width, before the right edge", () => {
		const item = tool("write", { path: "/tmp/sample.py", content: "a = 1" }, { status: "success" });
		const row = renderAlone(item, 60)[2] ?? "";
		const overhead = "● Write".length + 3 + " +1".length;
		const washEnd = row.indexOf("\x1b[49m");
		expect(washEnd).toBeGreaterThan(0);
		expect(row.slice(washEnd)).toBe(`\x1b[49m${" ".repeat(overhead - 2)}`);
	});

	it("shows ten lines collapsed with a hint and all lines expanded", () => {
		const content = Array.from(Array(12).keys(), (index) => `x${index}`).join("\n");
		const item = tool(
			"write",
			{ path: "notes.txt", content },
			{ status: "success", result: textResult("Successfully wrote") },
		);
		const collapsed = frame(renderAlone(item, 80));
		expect(collapsed).toHaveLength(2 + 10 + 2);
		expect(collapsed.at(-2)).toBe("  ... (2 more lines, 12 total, ctrl+o to expand)");
		expect(collapsed.at(-1)).toBe("  Added 12 lines");
		const expanded = frame(renderAlone(item, 80, { expanded: true }));
		expect(expanded.at(-2)).toBe("  Added 12 lines");
		expect(expanded.at(-1)).toBe("  (ctrl+o to collapse)");
	});

	it("shows an error result after a blank row", () => {
		const item = tool("write", { path: "/x", content: "a" }, { status: "error", result: textResult("EACCES", true) });
		expect(frame(renderAlone(item, 40))).toEqual(["", "● Write (/x) +1", "  +1 a", "  Added 1 line", "", "  EACCES"]);
	});

	it("shortens the home directory and marks a missing path", () => {
		const item = tool("write", { path: "/home/dev/a.txt", content: "" });
		expect(frame(renderAlone(item, 40))[1]).toBe("● Write (~/a.txt)");
		expect(frame(renderAlone(tool("write", { content: "x" }), 40))[1]).toBe("● Write ([invalid arg]) +1");
	});

	it("links the path when the terminal supports hyperlinks", () => {
		const rows = renderAlone(tool("write", { path: "a.txt", content: "" }), 40, { env: { hyperlinks: true } });
		expect(rows[1]).toContain(`\x1b]8;;${pathToFileURL(join(ENV.cwd, "a.txt")).href}`);
	});
});

describe("edit tool", () => {
	const diff = " 10 fn main() {\n-11     let x = 1;\n+11     let x = 2;\n 12 }";
	const args = { path: "src/main.rs", edits: [{ oldText: "    let x = 1;\n", newText: "    let x = 2;\n" }] };

	it("shows the whole diff under the heading with +A -R", () => {
		const rows = renderAlone(tool("edit", args, { status: "running", editPreview: { kind: "diff", diff } }), 60);
		expect(frame(rows)).toEqual([
			"",
			"● Edit (src/main.rs) +1 -1",
			"   10 fn main() {",
			"  -11     let x = 1;",
			"  +11     let x = 2;",
			"   12 }",
		]);
		expect(rows[1]).toContain(`${theme.fg("toolDiffAdded", "+1")} ${theme.fg("toolDiffRemoved", "-1")}`);
		expect(rows[2]).toContain(theme.fg("toolDiffContext", " 10"));
		expect(rows[3]).toContain(theme.getBgAnsi("toolDiffRemovedBg"));
		expect(rows[4]).toContain(theme.getBgAnsi("toolDiffAddedBg"));
	});

	it("emphasises the changed token with the blended wash", () => {
		const rows = renderAlone(tool("edit", args, { status: "running", editPreview: { kind: "diff", diff } }), 60);
		expect(rows[4]).toContain("\x1b[48;2;31;73;52m");
		expect(rows[3]).toContain("\x1b[48;2;89;35;31m");
	});

	it("replaces the preview with the result's diff", () => {
		const result = textResult("Successfully replaced", false, { diff: "+1 new line", patch: "" });
		const rows = renderAlone(
			tool("edit", args, { status: "success", editPreview: { kind: "diff", diff }, result }),
			60,
		);
		expect(frame(rows)).toEqual(["", "● Edit (src/main.rs) +1 -1", "  +1 new line"]);
	});

	it("shows a preview failure as error text", () => {
		const item = tool("edit", args, {
			status: "error",
			editPreview: { kind: "error", error: "Could not find the exact text in src/main.rs." },
			result: textResult("Could not find the exact text in src/main.rs.", true),
		});
		const rows = renderAlone(item, 60);
		expect(frame(rows)).toEqual(["", "● Edit (src/main.rs) +1 -1", "  Could not find the exact text in src/main.rs."]);
		expect(rows[1]?.startsWith(theme.fg("error", "●"))).toBe(true);
	});

	it("adds a different result error in column 3", () => {
		const item = tool("edit", args, {
			status: "error",
			editPreview: { kind: "diff", diff: "+1 a" },
			result: textResult("disk full", true),
		});
		expect(frame(renderAlone(item, 60)).at(-1)).toBe("   disk full");
	});
});

describe("explore block", () => {
	const entry = (
		toolName: ExploreEntry["toolName"],
		args: Record<string, unknown>,
		status: ExploreEntry["status"] = "success",
	) => ({
		toolCallId: `${toolName}-${JSON.stringify(args)}`,
		toolName,
		args,
		status,
	});
	const block = (entries: ExploreEntry[], extra: Partial<ExploreItem> = {}): ExploreItem => ({
		kind: "explore",
		id: "e",
		revision: 1,
		entries,
		open: false,
		replayed: false,
		startedAt: 0,
		durationMs: 1200,
		...extra,
	});

	it("lists reads and searches with a summary", () => {
		const item = block(
			[entry("read", { path: "src/lib.rs", offset: 1, limit: 200 }), entry("grep", { pattern: "fn parse" })],
			{
				open: true,
			},
		);
		const rows = renderAlone(item, 60, { now: 1500 });
		expect(frame(rows)).toEqual([
			"",
			"● Exploring (1s)",
			"  Read lib.rs L1-200",
			"  Searched text fn parse",
			"  1 search, 1 read",
		]);
		expect(rows[2]).toContain(theme.fg("muted", "Read"));
		expect(rows[2]).toContain(theme.fg("toolTitle", "lib.rs"));
		expect(rows[1]).toContain(theme.fg("muted", " (1s)"));
	});

	it("settles as Explored with the final time", () => {
		const item = block([
			entry("read", { path: "a/parser.rs", offset: 1, limit: 200 }),
			entry("grep", { pattern: "fn parse" }),
		]);
		const rows = renderAlone(item, 60);
		expect(frame(rows)[1]).toBe("● Explored (1s)");
		expect(rows[1]?.startsWith(theme.fg("success", "●"))).toBe(true);
	});

	it("shows the last four of five calls when collapsed", () => {
		const entries = Array.from(Array(5).keys(), (index) => entry("find", { pattern: `pattern-${index}` }));
		expect(frame(renderAlone(block(entries, { open: true }), 60, { now: 3000 }))).toEqual([
			"",
			"● Exploring (3s)",
			"  ...",
			"  Searched files pattern-1",
			"  Searched files pattern-2",
			"  Searched files pattern-3",
			"  Searched files pattern-4",
			"  5 searches",
			"  (1 more, ctrl+o to expand)",
		]);
	});

	it("gives every call its own dot when expanded", () => {
		const entries = Array.from(Array(5).keys(), (index) => entry("find", { pattern: `pattern-${index}` }));
		expect(frame(renderAlone(block(entries, { durationMs: 3000 }), 60, { expanded: true }))).toEqual([
			"",
			"  Explored (3s)",
			"● Searched files pattern-0",
			"● Searched files pattern-1",
			"● Searched files pattern-2",
			"● Searched files pattern-3",
			"● Searched files pattern-4",
			"  5 searches",
			"  (ctrl+o to collapse)",
		]);
	});

	it("reports a failed read with an error dot", () => {
		const rows = renderAlone(block([entry("read", { path: "does-not-exist.txt" }, "error")], { durationMs: 12 }), 60);
		expect(frame(rows)).toEqual(["", "● Explored (12ms)", "  Read does-not-exist.txt", "  1 read, 1 failed"]);
		expect(rows[1]?.startsWith(theme.fg("error", "●"))).toBe(true);
	});

	it("lists directories and read ranges without a limit; replayed blocks have no time", () => {
		const item = block([entry("ls", { path: "" }), entry("read", { path: "x.ts", offset: 40 })], { replayed: true });
		expect(frame(renderAlone(item, 60))).toEqual([
			"",
			"● Explored",
			"  Listed .",
			"  Read x.ts L40-",
			"  1 read, 1 listing",
		]);
	});
});

describe("bash mode", () => {
	const item = (extra: Partial<BashModeItem>): BashModeItem => ({
		kind: "bashMode",
		id: "b",
		revision: 1,
		command: "ls -la",
		excludeFromContext: false,
		status: "running",
		output: "",
		cancelled: false,
		...extra,
	});

	it("shows a running command with its output after a blank row", () => {
		const rows = renderAlone(item({ output: "total 8\ndrwxr-xr-x  3 dev staff  96 Nov 25 10:00 ." }), 60);
		expect(frame(rows)).toEqual([
			"",
			"● Bash (escape/ctrl+c to cancel)",
			"  $ ls -la",
			"",
			"  total 8",
			"  drwxr-xr-x  3 dev staff  96 Nov 25 10:00 .",
		]);
		expect(rows[2]).toContain(theme.fg("bashMode", "$ ls -la"));
	});

	it("shows a non-zero exit after completion", () => {
		const rows = renderAlone(item({ command: "false", status: "error", exitCode: 1 }), 60);
		expect(frame(rows)).toEqual(["", "● Bash", "  $ false", "", "  (exit 1)"]);
		expect(rows[4]).toContain(theme.fg("error", "(exit 1)"));
	});

	it("dims commands excluded from context and keeps the last 20 lines collapsed", () => {
		const output = Array.from(Array(25).keys(), (index) => `l${index}`).join("\n");
		const rows = renderAlone(
			item({ command: "seq", excludeFromContext: true, status: "success", exitCode: 0, output }),
			60,
		);
		const lines = frame(rows);
		expect(lines[1]).toBe("● Bash (excluded from context)");
		expect(rows[2]).toContain(theme.fg("dim", "$ seq"));
		expect(lines.slice(3, 5)).toEqual(["  l5", "  l6"]);
		expect(lines.at(-1)).toBe("  ... 5 more lines (ctrl+o to expand)");
	});

	it("marks a cancelled command", () => {
		expect(frame(renderAlone(item({ status: "error", cancelled: true }), 60)).at(-1)).toBe("  (cancelled)");
	});
});

describe("other tools", () => {
	it("shows context_fold calls with their action", () => {
		const item = tool(
			"context_fold",
			{ action: "fold", from: "s1", to: "s4" },
			{ status: "success", result: textResult("Folded.") },
		);
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Context_fold (fold s1 .. s4)", "  Folded."]);
	});

	it("shows the fold id and the saved transcript path for file recovery", () => {
		const item = tool(
			"context_fold",
			{ action: "restore_to_file", fold_id: "f1" },
			{ status: "success", result: textResult("Saved the transcript to /tmp/fold.txt.") },
		);
		expect(frame(renderAlone(item, 60))).toEqual([
			"",
			"● Context_fold (restore_to_file f1)",
			"  Saved the transcript to /tmp/fold.txt.",
		]);
	});

	it("shows the id of a folded result the model reads", () => {
		const item = tool("context_fold", { action: "read", entry_id: "r1" });
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Context_fold (read r1)"]);
	});

	it.each([
		[{}, "fold default range"],
		[{ from: "s1" }, "fold from s1"],
		[{ to: "s4" }, "fold through s4"],
	])("shows a fold with optional bounds as %j (%s)", (bounds, detail) => {
		const item = tool("context_fold", { action: "fold", summary: "x", ...bounds });
		expect(frame(renderAlone(item, 60))).toEqual(["", `● Context_fold (${detail})`]);
	});

	it("hoists the first output line of a tool without a definition and shows its arguments when expanded", () => {
		const item = tool("lookup", { q: "x" }, { status: "success", result: textResult("\nfirst\nsecond") });
		expect(frame(renderAlone(item, 40))).toEqual(["", "● Lookup first", "  second"]);
		expect(frame(renderAlone(item, 40, { expanded: true }))).toEqual([
			"",
			"● Lookup first",
			"  second",
			"",
			"  {",
			'    "q": "x"',
			"  }",
			"  (ctrl+o to collapse)",
		]);
	});

	it("draws an extension tool through its renderCall and renderResult", () => {
		const item = tool(
			"deploy",
			{ env: "prod" },
			{
				status: "success",
				result: textResult("ok"),
				renderers: {
					renderCall: (args, callTheme, context) =>
						new Text(`to ${JSON.stringify(args)} ${context.argsComplete}`, 0, 0),
					renderResult: (result, options) => new Text(`done ${options.expanded} ${result.content.length}`, 0, 0),
				},
			},
		);
		expect(frame(renderAlone(item, 40))).toEqual(["", '● Deploy (to {"env":"prod"} true)', "  done false 1"]);
	});

	it("lets renderShell self tools draw their own framing", () => {
		const item = tool(
			"panel",
			{},
			{
				status: "success",
				result: textResult("ok"),
				renderers: { renderShell: "self", renderCall: () => new Text("custom frame", 0, 0) },
			},
		);
		expect(frame(renderAlone(item, 40))).toEqual(["", "custom frame"]);
	});

	it("shows a renderer failure instead of breaking the transcript", () => {
		const item = tool(
			"deploy",
			{},
			{
				status: "running",
				renderers: {
					renderCall: () => {
						throw new Error("bad call");
					},
				},
			},
		);
		expect(frame(renderAlone(item, 40))).toEqual(["", "● Deploy", "  deploy renderCall failed: bad call"]);
	});

	it("falls back to a text line for images when images are off", () => {
		const item = tool(
			"screenshot",
			{},
			{
				status: "success",
				result: { content: [{ type: "image", data: "", mimeType: "image/png" }], isError: false },
			},
		);
		expect(frame(renderAlone(item, 60))).toEqual(["", "● Screenshot", "", "  [Image: [image/png]]"]);
	});
});
