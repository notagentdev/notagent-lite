import { describe, expect, it } from "vitest";
import { helpText, parseArgs } from "../../src/cli/args.ts";
import { resolveMode } from "../../src/cli/main.ts";

describe("CLI argument parsing", () => {
	it("parses value options and collects repeatable paths and append prompts", () => {
		const result = parseArgs([
			"--provider",
			"openai",
			"--model=m1",
			"--model",
			"m2:high",
			"--models=a, b*, c",
			"--api-key=key",
			"--thinking",
			"xhigh",
			"--system-prompt=system",
			"--append-system-prompt",
			"one",
			"--append-system-prompt=two",
			"--mode=json",
			"--session",
			"id",
			"--fork=source",
			"--session-dir",
			"./sessions",
			"-t",
			"read, grep",
			"--extension=first",
			"-e",
			"second",
			"--skill",
			"first",
			"--skill=second",
			"--prompt-template",
			"one",
			"--prompt-template=two",
			"--theme",
			"dark.json",
			"--theme=light.json",
			"--tui-mode=fullscreen",
			"--list-models",
			"openai",
		]);
		expect(result).toMatchObject({
			provider: "openai",
			model: "m2:high",
			models: ["a", "b*", "c"],
			apiKey: "key",
			thinking: "xhigh",
			systemPrompt: "system",
			appendSystemPrompt: ["one", "two"],
			mode: "json",
			session: "id",
			fork: "source",
			sessionDir: "./sessions",
			tools: ["read", "grep"],
			extensions: ["first", "second"],
			skills: ["first", "second"],
			promptTemplates: ["one", "two"],
			themes: ["dark.json", "light.json"],
			tuiMode: "fullscreen",
			listModels: "openai",
			diagnostics: [],
		});
	});

	it("accepts every switch and documented short alias", () => {
		for (const args of [
			[
				"-p",
				"-c",
				"-r",
				"--no-session",
				"-nt",
				"-nbt",
				"-ne",
				"-ns",
				"-np",
				"--trust",
				"-nc",
				"--verbose",
				"--offline",
				"-h",
				"-v",
			],
			[
				"--print",
				"--continue",
				"--resume",
				"--no-session",
				"--no-tools",
				"--no-builtin-tools",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--trust",
				"--no-context-files",
				"--verbose",
				"--offline",
				"--help",
				"--version",
			],
		]) {
			expect(parseArgs(args)).toMatchObject({
				print: true,
				continue: true,
				resume: true,
				noSession: true,
				noTools: true,
				noBuiltinTools: true,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				trust: true,
				noContextFiles: true,
				verbose: true,
				offline: true,
				help: true,
				version: true,
				diagnostics: [],
			});
		}
	});

	it("recognizes attached files and lets -- protect positional prompts", () => {
		expect(
			parseArgs(["@notes.txt", "first", "--list-models", "@image.png", "--", "--text", "@extra.txt", "-"]),
		).toMatchObject({
			fileArgs: ["notes.txt", "image.png", "extra.txt"],
			messages: ["first", "--text", "-"],
			listModels: true,
			diagnostics: [],
		});
	});

	it("collects unknown options and resolves extension string and boolean values on a second pass", () => {
		const argv = ["--flag", "prompt", "--label=one", "--flag=false", "--label", "last", "--orphan"];
		expect(parseArgs(argv).unknownFlags).toEqual(
			new Map<string, boolean | string>([
				["flag", "false"],
				["label", true],
				["orphan", true],
			]),
		);
		const flags = new Map([
			["flag", { type: "boolean" }],
			["label", { type: "string" }],
		] as const);
		expect(parseArgs(argv, flags)).toMatchObject({
			unknownFlags: new Map<string, boolean | string>([
				["flag", false],
				["label", "last"],
			]),
			messages: ["prompt"],
			diagnostics: ["Unknown option: --orphan."],
		});
		expect(parseArgs(["--label", "--flag=maybe", "-z"], flags).diagnostics).toEqual([
			"--label requires a value.",
			"--flag expects true or false.",
			"Unknown option: -z.",
		]);
	});

	it("reports missing or invalid values and rejects HTML export", () => {
		expect(
			parseArgs(["--model", "--mode=yaml", "--thinking=no", "--tui-mode=wide", "--export=x", "--print=no"]).diagnostics,
		).toEqual([
			"--model requires <pattern>.",
			'Invalid value "yaml" for --mode. Expected text, json, rpc.',
			'Invalid value "no" for --thinking. Expected off, minimal, low, medium, high, xhigh, max.',
			'Invalid value "wide" for --tui-mode. Expected regular, fullscreen.',
			"--export is not supported.",
			"--print does not take a value.",
		]);
		expect(helpText()).not.toContain("--export");
	});

	it("chooses RPC and JSON explicitly, and uses terminal availability for text mode", () => {
		expect(resolveMode({ mode: "rpc", print: true }, false, false)).toBe("rpc");
		expect(resolveMode({ mode: "json", print: true }, true, true)).toBe("json");
		expect(resolveMode({ mode: "text" }, true, true)).toBe("interactive");
		expect(resolveMode({}, true, false)).toBe("print");
		expect(resolveMode({}, false, true)).toBe("print");
		expect(resolveMode({ print: true }, true, true)).toBe("print");
	});
});

it("parses documented aliases before extension flags and accepts a leading tool removal", () => {
	const result = parseArgs(
		[
			"--session-id",
			"team.1",
			"-n",
			"Review",
			"-t",
			"-write",
			"-xt",
			"g*",
			"--use-theme",
			"light/dark",
			"--no-themes",
			"-a",
			"-na",
		],
		new Map([["session-id", { type: "boolean" }]]),
	);
	expect(result).toMatchObject({
		sessionId: "team.1",
		name: "Review",
		tools: ["-write"],
		excludeTools: ["g*"],
		useTheme: "light/dark",
		noThemes: true,
		trust: false,
		diagnostics: [],
	});
	expect(result.unknownFlags.size).toBe(0);
});

it("declares the three denial aliases, lists them in help and preserves literal arguments after the delimiter", () => {
	const args = parseArgs(["--no-trust"]);
	expect(args).toMatchObject({ trust: false, diagnostics: [] });
	expect(parseArgs(["--no-approve"])).toEqual(args);
	expect(parseArgs(["-na"])).toEqual(args);
	expect(helpText()).toContain("--no-trust, --no-approve, -na");
	expect(parseArgs(["--no-trust=true"]).diagnostics).toEqual(["--no-trust does not take a value."]);
	expect(parseArgs(["--", "--no-trust"])).toMatchObject({ messages: ["--no-trust"], diagnostics: [] });
	expect(parseArgs(["--", "--no-trust"]).trust).toBeUndefined();
});

it("parses an exact experimental feature selection and lists every valid name for an unknown one", () => {
	const defaults = {
		compactPrompt: false,
		unchangedReads: false,
		leanMutations: false,
		shellPreview: false,
		searchPreview: false,
		repeatBreaker: false,
		pruneOutputs: false,
		quietShell: false,
		thenRun: false,
		packOutputs: false,
	};
	expect(parseArgs([]).experimental).toBeUndefined();
	expect(parseArgs(["--experimental="]).experimental).toEqual(defaults);
	expect(parseArgs(["--experimental", "shellPreview, leanMutations"])).toMatchObject({
		experimental: { ...defaults, shellPreview: true, leanMutations: true },
		diagnostics: [],
	});
	const invalid = parseArgs(["--experimental=compactPrompt,readPage"]);
	expect(invalid.experimental).toBeUndefined();
	for (const name of ["readPage", ...Object.keys(defaults)]) expect(invalid.diagnostics[0]).toContain(name);
	expect(parseArgs(["--experimental"]).diagnostics).toHaveLength(1);
});
