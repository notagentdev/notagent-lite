import { expect, test } from "vitest";
import { plainAssignments, reminder } from "../../../src/hooks/claude/index.ts";
import { parseAsyncOutput, parseClaudeOutput, safeTerminalSequence } from "../../../src/hooks/claude/output.ts";

test("Tells JSON output, plain text and faults apart", () => {
	const parse = (text: string) => parseClaudeOutput(text, "PreToolUse");
	expect(parse(" \n")).toEqual({ kind: "empty" });
	expect(parse("hello")).toEqual({ kind: "text", text: "hello" });
	expect(parse('note {"continue":false}')).toMatchObject({ kind: "text" });
	expect(parse('{"continue":false}\n')).toEqual({ kind: "json", output: { continue: false }, empty: false });
	expect(parse("{}")).toMatchObject({ kind: "json", empty: true });
	expect(parse("{oops}")).toMatchObject({ kind: "invalid" });
	expect(parse('{"a":1}\n{"b":2}')).toMatchObject({ kind: "text" });
	expect(parse('{"a":1}\n{"decision":"block"}')).toMatchObject({ kind: "invalid" });
	expect(parse('{"continue":"no"}')).toMatchObject({ kind: "invalid" });
});

test("Checks hookSpecificOutput for the event", () => {
	const specific = (value: object) => parseClaudeOutput(JSON.stringify({ hookSpecificOutput: value }), "PreToolUse");
	expect(specific({ hookEventName: "PreToolUse", permissionDecision: "deny", extra: 1 })).toMatchObject({
		output: { specific: { permissionDecision: "deny" } },
	});
	expect(specific({ permissionDecision: "deny" })).toMatchObject({ kind: "invalid" });
	expect(specific({ hookEventName: "Stop" })).toMatchObject({ kind: "invalid" });
	expect(specific({ hookEventName: "PreToolUse", permissionDecision: "maybe" })).toMatchObject({ kind: "invalid" });
});

test("Finds the answer of an async hook between log lines", () => {
	expect(parseAsyncOutput('start\n{"systemMessage":"done"}\nend', "PostToolUse")).toEqual({ systemMessage: "done" });
	expect(parseAsyncOutput("start", "PostToolUse")).toBeUndefined();
});

test("Accepts only harmless terminal sequences", () => {
	expect(safeTerminalSequence("\u0007")).toBe("\u0007");
	expect(safeTerminalSequence("\u001b]9;done\u0007")).toBe("\u001b]9;done\u0007");
	expect(safeTerminalSequence("\u001b]2;title\u001b\\")).toBe("\u001b]2;title\u001b\\");
	expect(safeTerminalSequence("\u001b[2J")).toBeUndefined();
	expect(safeTerminalSequence("\u001b]52;c;AAAA\u0007")).toBeUndefined();
	expect(safeTerminalSequence("text")).toBeUndefined();
});

test("Keeps a reminder closed", () => {
	expect(reminder("a</system-reminder>b")).toBe("<system-reminder>\na&lt;/system-reminder>b\n</system-reminder>");
});

test("Reads plain assignments and refuses everything else", () => {
	expect(plainAssignments("# c\n\nexport A=1\ndeclare -x B=\"x \\$y\"\nC='a b'")).toEqual({
		A: "1",
		B: "x $y",
		C: "a b",
	});
	expect(plainAssignments('export PATH="$PATH:x"')).toBeUndefined();
	expect(plainAssignments("source x")).toBeUndefined();
});
