import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

import {
	type ExperimentalSettings,
	experimentalNames,
	isExperimentalFeature,
	resolveExperimental,
} from "../config/index.ts";

export interface Args {
	experimental?: ExperimentalSettings;
	provider?: string;
	model?: string;
	models?: string[];
	apiKey?: string;
	thinking?: ThinkingLevel;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	mode?: "text" | "json" | "rpc";
	print?: boolean;
	continue?: boolean;
	resume?: boolean;
	session?: string;
	sessionId?: string;
	name?: string;
	fork?: string;
	noSession?: boolean;
	sessionDir?: string;
	tools?: string[];
	excludeTools?: string[];
	noTools?: boolean;
	noBuiltinTools?: boolean;
	extensions?: string[];
	noExtensions?: boolean;
	noMcp?: boolean;
	skills?: string[];
	noSkills?: boolean;
	promptTemplates?: string[];
	noPromptTemplates?: boolean;
	themes?: string[];
	useTheme?: string;
	noThemes?: boolean;
	tuiMode?: "regular" | "fullscreen";
	trust?: boolean;
	noContextFiles?: boolean;
	verbose?: boolean;
	offline?: boolean;
	init?: boolean;
	initOnly?: boolean;
	maintenance?: boolean;
	listModels?: string | true;
	help?: boolean;
	version?: boolean;
	fileArgs: string[];
	messages: string[];
	unknownFlags: Map<string, boolean | string>;
	diagnostics: string[];
}

type FlagValue = boolean | string;
type Option = {
	names: string;
	value?: string;
	description: string;
	apply: (args: Args, value: string) => void;
};

function toggle(
	key: keyof Pick<
		Args,
		| "print"
		| "continue"
		| "resume"
		| "noSession"
		| "noTools"
		| "noBuiltinTools"
		| "noThemes"
		| "noExtensions"
		| "noMcp"
		| "noSkills"
		| "noPromptTemplates"
		| "trust"
		| "noContextFiles"
		| "verbose"
		| "offline"
		| "init"
		| "initOnly"
		| "maintenance"
		| "help"
		| "version"
	>,
	names: string,
	description: string,
): Option {
	return {
		names,
		description,
		apply: (args) => {
			args[key] = true;
		},
	};
}

function values<const T extends string>(args: Args, name: string, value: string, choices: readonly T[]): T | undefined {
	const match = choices.find((choice) => choice === value);
	if (!match) args.diagnostics.push(`Invalid value "${value}" for ${name}. Expected ${choices.join(", ")}.`);
	return match;
}

function splitList(value: string): string[] {
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function textOption(key: "sessionId" | "name" | "useTheme", names: string, value: string, description: string): Option {
	return {
		names,
		value,
		description,
		apply: (args, value) => {
			args[key] = value;
		},
	};
}

const options: Option[] = [
	{
		names: "--experimental",
		value: "<name,name,...>",
		description: "Enable exactly these experimental features for this process (empty list disables all)",
		apply: (args, value) => {
			const enabled = resolveExperimental();
			for (const name of splitList(value)) {
				if (!isExperimentalFeature(name)) {
					args.diagnostics.push(
						`Unknown experimental feature "${name}". Valid names: ${experimentalNames.join(", ")}.`,
					);
					return;
				}
				enabled[name] = true;
			}
			args.experimental = enabled;
		},
	},
	{
		names: "--provider",
		value: "<name>",
		description: "Provider to search (requires --model)",
		apply: (a, v) => {
			a.provider = v;
		},
	},
	{
		names: "--model",
		value: "<pattern>",
		description: "Model ID or pattern, optionally provider/id:thinking",
		apply: (a, v) => {
			a.model = v;
		},
	},
	{
		names: "--models",
		value: "<patterns>",
		description: "Comma-separated model scope with glob support",
		apply: (a, v) => {
			a.models = splitList(v);
		},
	},
	{
		names: "--api-key",
		value: "<key>",
		description: "Use a temporary API key for the selected provider",
		apply: (a, v) => {
			a.apiKey = v;
		},
	},
	{
		names: "--thinking",
		value: "<level>",
		description: "off, minimal, low, medium, high, xhigh, or max",
		apply: (a, v) => {
			a.thinking = values(a, "--thinking", v, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		},
	},
	{
		names: "--system-prompt",
		value: "<text|path>",
		description: "Replace the default system prompt",
		apply: (a, v) => {
			a.systemPrompt = v;
		},
	},
	{
		names: "--append-system-prompt",
		value: "<text|path>",
		description: "Append to the system prompt (repeatable)",
		apply: (a, v) => {
			a.appendSystemPrompt ??= [];
			a.appendSystemPrompt.push(v);
		},
	},
	{
		names: "--mode",
		value: "<mode>",
		description: "Select text, json, or rpc",
		apply: (a, v) => {
			a.mode = values(a, "--mode", v, ["text", "json", "rpc"]);
		},
	},
	toggle("print", "--print, -p", "Run prompts once and print the final reply"),
	toggle("continue", "--continue, -c", "Continue the most recent session in this project"),
	toggle("resume", "--resume, -r", "Choose a session to resume in a terminal"),
	{
		names: "--session",
		value: "<path|id>",
		description: "Open a session by file path or ID prefix",
		apply: (a, v) => {
			a.session = v;
		},
	},
	{
		names: "--fork",
		value: "<path|id>",
		description: "Copy a session into the current project",
		apply: (a, v) => {
			a.fork = v;
		},
	},
	textOption("sessionId", "--session-id", "<id>", "Open or create a session by its exact ID"),
	textOption("name", "--name, -n", "<name>", "Set the session display name"),
	toggle("noSession", "--no-session", "Use an in-memory session"),
	{
		names: "--session-dir",
		value: "<dir>",
		description: "Set the session storage and lookup directory",
		apply: (a, v) => {
			a.sessionDir = v;
		},
	},
	{
		names: "--tools, -t",
		value: "<names>",
		description: "Comma-separated built-in tools to enable",
		apply: (a, v) => {
			a.tools = splitList(v);
		},
	},
	{
		names: "--exclude-tools, -xt",
		value: "<patterns>",
		description: "Exclude tools by name or glob",
		apply: (args, value) => {
			args.excludeTools = splitList(value);
		},
	},
	toggle("noTools", "--no-tools, -nt", "Start with all tools disabled"),
	toggle("noBuiltinTools", "--no-builtin-tools, -nbt", "Start with built-in tools disabled"),
	{
		names: "--extension, -e",
		value: "<path>",
		description: "Load an extension or builtin:<name> (repeatable)",
		apply: (a, v) => {
			a.extensions ??= [];
			a.extensions.push(v);
		},
	},
	toggle("noExtensions", "--no-extensions, -ne", "Disable automatic extension discovery"),
	toggle("noMcp", "--no-mcp", "Disable built-in MCP support"),
	{
		names: "--skill",
		value: "<path>",
		description: "Load a skill file or directory (repeatable)",
		apply: (a, v) => {
			a.skills ??= [];
			a.skills.push(v);
		},
	},
	toggle("noSkills", "--no-skills, -ns", "Disable automatic skill discovery"),
	{
		names: "--prompt-template",
		value: "<path>",
		description: "Load a prompt template file or directory (repeatable)",
		apply: (a, v) => {
			a.promptTemplates ??= [];
			a.promptTemplates.push(v);
		},
	},
	toggle("noPromptTemplates", "--no-prompt-templates, -np", "Disable automatic prompt-template discovery"),
	{
		names: "--theme",
		value: "<path>",
		description: "Load an interactive theme file or directory (repeatable)",
		apply: (a, v) => {
			a.themes ??= [];
			a.themes.push(v);
		},
	},
	{
		names: "--tui-mode",
		value: "<mode>",
		description: "Select regular or fullscreen terminal mode",
		apply: (a, v) => {
			a.tuiMode = values(a, "--tui-mode", v, ["regular", "fullscreen"]);
		},
	},
	textOption("useTheme", "--use-theme", "<name[/name]>", "Select the initial interactive theme"),
	toggle("noThemes", "--no-themes", "Disable automatic theme discovery"),
	toggle("trust", "--trust, --approve, -a", "Trust project resources for this invocation"),
	{
		names: "--no-trust, --no-approve, -na",
		description: "Ignore trust-gated project resources for this invocation",
		apply: (args) => {
			args.trust = false;
		},
	},
	toggle("noContextFiles", "--no-context-files, -nc", "Skip project context files"),
	toggle("verbose", "--verbose", "Show verbose startup information"),
	toggle("offline", "--offline", "Use local package and model catalog data"),
	toggle("init", "--init", "Run the Setup hooks for init before the prompts of a print run"),
	toggle("maintenance", "--maintenance", "Run the Setup hooks for maintenance before the prompts of a print run"),
	toggle("initOnly", "--init-only", "Run the Setup and SessionStart hooks, then exit"),
	{
		names: "--list-models",
		value: "[search]",
		description: "List available models, optionally filtered",
		apply: (a, v) => {
			a.listModels = v || true;
		},
	},
	toggle("help", "--help, -h", "Show this help"),
	toggle("version", "--version, -v", "Show the version"),
];

const byName = new Map(options.flatMap((option) => option.names.split(", ").map((name) => [name, option] as const)));

function addPositional(result: Args, arg: string): void {
	if (!arg.startsWith("@") || arg === "@") result.messages.push(arg);
	else result.fileArgs.push(arg.slice(1));
}

function nextValue(value: string | undefined): value is string {
	return value !== undefined && (!value.startsWith("-") || value === "-");
}

export function parseArgs(argv: readonly string[], flags?: ReadonlyMap<string, { type: "boolean" | "string" }>): Args {
	const result: Args = { fileArgs: [], messages: [], unknownFlags: new Map<string, FlagValue>(), diagnostics: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) break;
		if (arg === "--") {
			for (const rest of argv.slice(i + 1)) addPositional(result, rest);
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			addPositional(result, arg);
			continue;
		}
		const eq = arg.indexOf("=");
		const name = eq < 0 ? arg : arg.slice(0, eq);
		const inline = eq < 0 ? undefined : arg.slice(eq + 1);
		const next = argv[i + 1];
		const option = byName.get(name);
		if (option) {
			if (!option.value) {
				if (inline !== undefined) result.diagnostics.push(`${name} does not take a value.`);
				else option.apply(result, "");
			} else if (inline !== undefined) {
				if (
					inline.length === 0 &&
					!["--experimental", "--system-prompt", "--append-system-prompt", "--list-models"].includes(name)
				)
					result.diagnostics.push(`${name} requires ${option.value}.`);
				else option.apply(result, inline);
			} else if (
				next !== undefined &&
				((nextValue(next) && (name !== "--list-models" || !next.startsWith("@"))) ||
					((name === "--tools" || name === "-t") && /^-[^-]/.test(next) && !byName.has(next)) ||
					((name === "--extension" || name === "-e") && next.startsWith("-builtin:")))
			) {
				option.apply(result, next);
				i++;
			} else if (name === "--list-models") option.apply(result, "");
			else result.diagnostics.push(`${name} requires ${option.value}.`);
			continue;
		}
		if (name === "--export") {
			result.diagnostics.push("--export is not supported.");
			continue;
		}
		const flag = name.slice(2);
		const definition = flags?.get(flag);
		if (!name.startsWith("--") || (flags && !definition)) {
			result.diagnostics.push(`Unknown option: ${name}.`);
		} else if (!definition) {
			result.unknownFlags.set(flag, inline ?? true);
		} else if (definition.type === "boolean") {
			if (inline === undefined || inline === "true" || inline === "false")
				result.unknownFlags.set(flag, inline !== "false");
			else result.diagnostics.push(`${name} expects true or false.`);
		} else if (inline !== undefined) {
			result.unknownFlags.set(flag, inline);
		} else if (nextValue(next)) {
			result.unknownFlags.set(flag, next);
			i++;
		} else {
			result.diagnostics.push(`${name} requires a value.`);
		}
	}
	return result;
}

export function helpText(
	flags: ReadonlyMap<string, { type: "boolean" | "string"; description?: string }> = new Map(),
): string {
	const lines = options.map(
		({ names, value, description }) => `  ${[names, value].filter(Boolean).join(" ").padEnd(34)} ${description}`,
	);
	return [
		"Usage: notagent-lite [options] [--] [@files...] [messages...]",
		"",
		...lines,
		...Array.from(flags, ([name, definition]) => {
			const usage = `--${name}${definition.type === "string" ? " <value>" : ""}`;
			return `  ${usage.padEnd(34)} ${definition.description ?? ""}`;
		}),
		"",
		"Commands: install, remove, list, update, auth (append --help for usage).",
		"          mcp <add|remove|list|login|logout> (use mcp --help for usage).",
		"Built-in extensions: codemode, tool-search, mcp (exclude with -e=-builtin:<name>).",
		"Text and image files can be attached with @path. Piped input joins the first prompt.",
		"",
	].join("\n");
}
