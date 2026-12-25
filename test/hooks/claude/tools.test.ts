import { expect, test } from "vitest";
import {
	fromClaudeInput,
	fromClaudeResponse,
	toClaudeInput,
	toClaudeResponse,
	toolSubjects,
} from "../../../src/hooks/index.ts";

test.each([
	["bash", { command: "ls", timeout: 5 }, { command: "ls", timeout: 5000 }],
	["read", { path: "a.ts", offset: 2 }, { file_path: "/p/a.ts", offset: 2 }],
	["write", { path: "/x/a.ts", content: "c" }, { file_path: "/x/a.ts", content: "c" }],
	[
		"edit",
		{ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
		{ file_path: "/p/a.ts", old_string: "a", new_string: "b", replace_all: false },
	],
	["grep", { pattern: "x", ignoreCase: true }, { pattern: "x", "-i": true, output_mode: "content" }],
	["find", { pattern: "*.ts" }, { pattern: "*.ts" }],
	["mcp__a__b", { q: 1 }, { q: 1 }],
])("Maps the input of %s to Claude Code and back", (tool, ours, claude) => {
	const mapped = toClaudeInput(tool, ours, "/p");
	expect(mapped).toEqual(claude);
	const back = fromClaudeInput(tool, mapped);
	expect(back).toEqual("path" in ours && ours.path === "a.ts" ? { ...ours, path: "/p/a.ts" } : ours);
});

test("Carries several edits in one call", () => {
	const edits = [
		{ oldText: "a", newText: "b" },
		{ oldText: "c", newText: "d" },
	];
	const mapped = toClaudeInput("edit", { path: "/a", edits }, "/p");
	expect(mapped).toMatchObject({ old_string: "a\nc", new_string: "b\nd", edits: [{ old_string: "a" }, {}] });
	expect(fromClaudeInput("edit", mapped)).toEqual({ path: "/a", edits });
	expect(toolSubjects("edit")).toEqual(["Edit", "edit", "MultiEdit"]);
});

test("Gives a shell result the Claude Code shape and takes it back", () => {
	const response = toClaudeResponse(
		"bash",
		{ command: "x" },
		{
			content: [{ type: "text", text: "shown" }],
			structuredContent: { output: "raw" },
			details: { fileChanges: { files: [{ path: "/p/new", status: "created" }] } },
		},
		"/p",
	);
	expect(response).toEqual({
		stdout: "raw",
		stderr: "",
		interrupted: false,
		isImage: false,
		bashEditDiff: { changedFiles: ["/p/new"], createdFiles: ["/p/new"] },
	});
	expect(fromClaudeResponse("bash", { stdout: "a", stderr: "b" })).toEqual([{ type: "text", text: "a\nb" }]);
	expect(fromClaudeResponse("bash", { text: "a" })).toBeUndefined();
	expect(fromClaudeResponse("read", "plain")).toEqual([{ type: "text", text: "plain" }]);
});
