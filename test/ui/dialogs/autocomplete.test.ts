import { describe, expect, it } from "vitest";
import {
	type ChatCommand,
	CombinedProvider,
	FileReferenceProvider,
	SlashCommandProvider,
} from "../../../src/ui/dialogs/autocomplete.ts";

const signal = new AbortController().signal;

const COMMANDS: ChatCommand[] = [
	{ name: "model", description: "Select a model", source: "builtin" },
	{ name: "resume", description: "Resume a session", source: "builtin" },
	{ name: "review", description: "Review the diff", argumentHint: "<range>", source: "prompt" },
	{
		name: "deploy",
		description: "Deploy",
		source: "extension",
		getArgumentCompletions: (prefix) =>
			["staging", "production"].filter((env) => env.startsWith(prefix)).map((env) => ({ value: env, label: env })),
	},
	{ name: "skill:pdf", description: "Work with PDFs", source: "skill" },
];

describe("slash commands", () => {
	it("lists commands with descriptions, argument hints and sources", async () => {
		const provider = new SlashCommandProvider(COMMANDS);
		const result = await provider.getSuggestions(["/"], 0, 1);
		expect(result?.prefix).toBe("/");
		expect(result?.items.map((item) => [item.label, item.description])).toEqual([
			["/model", "Select a model"],
			["/resume", "Resume a session"],
			["/review", "<range> — Review the diff (prompt)"],
			["/deploy", "Deploy (extension)"],
			["/skill:pdf", "Work with PDFs (skill)"],
		]);
	});

	it("ranks by fuzzy match and bounds the results", async () => {
		const provider = new SlashCommandProvider(COMMANDS, 2);
		const result = await provider.getSuggestions(["/re"], 0, 3);
		expect(result?.items.map((item) => item.value)).toEqual(["/resume", "/review"]);
		expect(await provider.getSuggestions(["/zzz"], 0, 4)).toBeNull();
	});

	it("completes only at the start of the message", async () => {
		const provider = new SlashCommandProvider(COMMANDS);
		expect(await provider.getSuggestions(["hello /mo"], 0, 9)).toBeNull();
		expect(await provider.getSuggestions(["x", "/mo"], 1, 3)).toBeNull();
	});

	it("inserts the command with a trailing space, then completes its arguments", async () => {
		const provider = new SlashCommandProvider(COMMANDS);
		const completed = provider.applyCompletion(["/dep"], 0, 4, { value: "/deploy", label: "/deploy" }, "/dep");
		expect(completed).toEqual({ lines: ["/deploy "], cursorLine: 0, cursorCol: 8 });
		const args = await provider.getSuggestions(["/deploy pro"], 0, 11);
		expect(args).toEqual({ items: [{ value: "production", label: "production" }], prefix: "pro" });
		const filled = provider.applyCompletion(
			["/deploy pro"],
			0,
			11,
			{ value: "production", label: "production" },
			"pro",
		);
		expect(filled).toEqual({ lines: ["/deploy production"], cursorLine: 0, cursorCol: 18 });
		expect(await provider.getSuggestions(["/model x"], 0, 8)).toBeNull();
	});
});

describe("file references", () => {
	const files = ["src/ui/index.ts", "src/ui/theme/theme.ts", "docs/my notes.md", "src/", "README.md"];
	const search = async (query: string) =>
		files.filter((file) => file.toLowerCase().includes(query.toLowerCase().slice(0, 1)));

	it("suggests files for an @ token anywhere, ranked and bounded", async () => {
		const provider = new FileReferenceProvider(search, 2);
		const result = await provider.getSuggestions(["look at @theme"], 0, 14, { signal });
		expect(result?.prefix).toBe("@theme");
		expect(result?.items[0]).toEqual({ value: "@src/ui/theme/theme.ts", label: "src/ui/theme/theme.ts" });
		expect(result?.items.length).toBeLessThanOrEqual(2);
		expect(provider.shouldTriggerFileCompletion(["a @x"], 0, 4)).toBe(true);
		expect(provider.shouldTriggerFileCompletion(["a@x"], 0, 3)).toBe(false);
	});

	it("quotes paths with spaces and keeps directories open", async () => {
		const provider = new FileReferenceProvider(search);
		const result = await provider.getSuggestions(["@notes"], 0, 6, { signal });
		expect(result?.items.map((item) => item.value)).toContain('@"docs/my notes.md"');
		expect(provider.applyCompletion(["@sr"], 0, 3, { value: "@src/", label: "src/" }, "@sr")).toEqual({
			lines: ["@src/"],
			cursorLine: 0,
			cursorCol: 5,
		});
		expect(
			provider.applyCompletion(["see @rea ok"], 0, 8, { value: "@README.md", label: "README.md" }, "@rea"),
		).toEqual({
			lines: ["see @README.md  ok"],
			cursorLine: 0,
			cursorCol: 15,
		});
	});

	it("completes inside a directory with spaces", async () => {
		const provider = new FileReferenceProvider(async () => ["my dir/", "my dir/a.txt"]);
		const complete = async (line: string, label: string) => {
			const result = await provider.getSuggestions([line], 0, line.length, { signal });
			const item = result?.items.find((candidate) => candidate.label === label);
			if (!result || !item) throw new Error(`No suggestion ${label} for ${line}`);
			return provider.applyCompletion([line], 0, line.length, item, result.prefix).lines[0];
		};
		const directory = await complete("see @my", "my dir/");
		expect(directory).toBe('see @"my dir/');
		expect(await complete(`${directory}a`, "my dir/a.txt")).toBe('see @"my dir/a.txt" ');
	});

	it("replaces a closing quote directly behind the cursor", async () => {
		const provider = new FileReferenceProvider(async () => ["my file.ts", "my.ts", "my dir/", "mydir/"]);
		const complete = async (before: string, after: string, label: string) => {
			const result = await provider.getSuggestions([before + after], 0, before.length, { signal });
			const item = result?.items.find((candidate) => candidate.label === label);
			if (!result || !item) throw new Error(`No suggestion ${label}`);
			const edit = provider.applyCompletion([before + after], 0, before.length, item, result.prefix);
			return `${edit.lines[0]?.slice(0, edit.cursorCol)}|${edit.lines[0]?.slice(edit.cursorCol)}`;
		};
		expect(await complete('see @"my', '" now', "my file.ts")).toBe('see @"my file.ts" | now');
		expect(await complete('see @"my', '" now', "my.ts")).toBe("see @my.ts | now");
		expect(await complete('see @"my', '" now', "mydir/")).toBe("see @mydir/| now");
		// The quote still closes a directory that waits for its next segment.
		expect(await complete('see @"my', '" now', "my dir/")).toBe('see @"my dir/|" now');
		expect(await complete("say @my", '" now', "my.ts")).toBe('say @my.ts |" now');
	});

	it("quotes paths that an unquoted reference cannot hold", async () => {
		const provider = new FileReferenceProvider(async () => ["a<b>.ts", "a.ts"]);
		const result = await provider.getSuggestions(["@a"], 0, 2, { signal });
		expect(result?.items.map(({ value }) => value).sort()).toEqual(['@"a<b>.ts"', "@a.ts"]);
	});

	it("drops results that arrive after the request was aborted", async () => {
		const controller = new AbortController();
		const provider = new FileReferenceProvider(async () => {
			controller.abort();
			return files;
		});
		expect(await provider.getSuggestions(["@x"], 0, 2, { signal: controller.signal })).toBeNull();
	});
});

describe("combined provider", () => {
	it("asks providers in order and completes with the one that answered", async () => {
		const combined = new CombinedProvider([
			new SlashCommandProvider(COMMANDS),
			new FileReferenceProvider(async () => ["a.ts"]),
		]);
		expect(combined.triggerCharacters).toEqual(["/", "@"]);
		const files = await combined.getSuggestions(["@a"], 0, 2, { signal });
		expect(files?.items).toEqual([{ value: "@a.ts", label: "a.ts" }]);
		expect(combined.applyCompletion(["@a"], 0, 2, { value: "@a.ts", label: "a.ts" }, "@a").lines).toEqual(["@a.ts "]);
		const commands = await combined.getSuggestions(["/mo"], 0, 3, { signal });
		expect(commands?.items[0]?.value).toBe("/model");
		expect(combined.shouldTriggerFileCompletion(["@"], 0, 1)).toBe(true);
	});
});
