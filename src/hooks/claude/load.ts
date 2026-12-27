import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isObject } from "../load.ts";
import {
	CLAUDE_HOOK_EVENTS,
	type ClaudeConfigFile,
	type ClaudeHandler,
	type ClaudeHook,
	type ClaudeHookConfig,
	type ClaudeHookDiagnostic,
	type ClaudeHookEvent,
	type ClaudeHookOrigin,
} from "./types.ts";

/** Which files of a Claude Code installation notagent-lite reads hooks from. */
export interface ClaudeHookSources {
	/** `settings.json` of the Claude configuration directory. */
	user?: boolean;
	/** `.claude/settings.json` and `.claude/settings.local.json` of a trusted project. */
	project?: boolean;
	/** Plugin directories with a `hooks/hooks.json`. */
	plugins?: readonly string[];
}

export interface LoadClaudeHooksOptions {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	sources?: ClaudeHookSources;
	env?: NodeJS.ProcessEnv;
	/** Prepares the text of our own settings files, which allow comments. */
	cleanSettings?: (text: string) => string;
}

type HandlerType = ClaudeHandler["type"];

const ALL_TYPES: readonly HandlerType[] = ["command", "http", "mcp_tool", "prompt", "agent"];
const JUDGED_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"PermissionDenied",
	"PostToolBatch",
	"PostToolUse",
	"PostToolUseFailure",
	"PreToolUse",
	"Stop",
	"SubagentStop",
	"TaskCompleted",
	"TaskCreated",
	"TeammateIdle",
	"UserPromptExpansion",
	"UserPromptSubmit",
]);

function supportedTypes(event: ClaudeHookEvent): readonly HandlerType[] {
	if (JUDGED_EVENTS.has(event)) return ALL_TYPES;
	if (event === "PermissionRequest") return ["command", "http", "mcp_tool", "prompt"];
	if (event === "Setup") return ["command"];
	if (event === "SessionStart") return ["command", "mcp_tool"];
	return ["command", "http", "mcp_tool"];
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

type FieldCheck = (value: unknown) => boolean;
const text: FieldCheck = (value) => isString(value) && value.trim() !== "";
const flag: FieldCheck = (value) => typeof value === "boolean";
const onFailure: FieldCheck = (value) => value === "continue" || value === "block";
const common: Record<string, FieldCheck> = {
	if: text,
	timeout: (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
	statusMessage: isString,
	once: flag,
};
const judged = { required: ["prompt"], fields: { ...common, prompt: text, model: text, continueOnBlock: flag } };
const shapes: Record<HandlerType, { required: string[]; fields: Record<string, FieldCheck> }> = {
	command: {
		required: ["command"],
		fields: {
			...common,
			command: text,
			args: isStrings,
			async: flag,
			asyncRewake: flag,
			rewakeMessage: isString,
			rewakeSummary: isString,
			shell: (value) => value === "bash" || value === "powershell",
			onFailure,
		},
	},
	http: {
		required: ["url"],
		fields: {
			...common,
			url: (value) => isString(value) && URL.canParse(value),
			headers: (value) => isObject(value) && Object.values(value).every(isString),
			allowedEnvVars: isStrings,
			onFailure,
		},
	},
	mcp_tool: {
		required: ["server", "tool"],
		fields: { ...common, server: text, tool: text, input: isObject, onFailure },
	},
	prompt: judged,
	agent: judged,
};

function parseHandler(raw: unknown, event: ClaudeHookEvent): ClaudeHandler | string {
	if (!isObject(raw)) return `a ${event} hook must be an object`;
	const type = ALL_TYPES.find((name) => name === raw.type);
	if (!type) return `a ${event} hook has the unknown type ${JSON.stringify(raw.type) ?? "undefined"}`;
	if (!supportedTypes(event).includes(type)) return `${event} does not support hooks of type "${type}"`;
	const { required, fields } = shapes[type];
	const handler: Record<string, unknown> = { type };
	for (const [name, check] of Object.entries(fields)) {
		if (raw[name] === undefined) {
			if (required.includes(name)) return `a ${event} hook of type "${type}" has no ${name}`;
		} else if (!check(raw[name])) return `a ${event} hook of type "${type}" has an invalid ${name}`;
		else handler[name] = raw[name];
	}
	// Every field was checked against the shape of its handler type above.
	return handler as unknown as ClaudeHandler;
}

/** Reads the value of a `hooks` key. An invalid part is reported and skipped; its neighbours stay. */
export function parseClaudeHooks(
	value: unknown,
	origin: ClaudeHookOrigin,
): { hooks: ClaudeHook[]; diagnostics: ClaudeHookDiagnostic[] } {
	const hooks: ClaudeHook[] = [];
	const diagnostics: ClaudeHookDiagnostic[] = [];
	const warn = (detail: string) => {
		diagnostics.push({
			level: "warning",
			source: origin.source,
			message: `Hook declaration in ${origin.source}: ${detail}`,
		});
	};
	if (!isObject(value)) {
		warn("expected an object that maps event names to hook groups");
		return { hooks, diagnostics };
	}
	for (const [name, groups] of Object.entries(value)) {
		const event = CLAUDE_HOOK_EVENTS.find((known) => known === name);
		if (!event) {
			warn(`unknown event "${name}"`);
			continue;
		}
		if (!Array.isArray(groups)) {
			warn(`${event} must be an array of hook groups`);
			continue;
		}
		for (const group of groups) {
			if (!isObject(group) || !Array.isArray(group.hooks)) {
				warn(`a ${event} group must be an object with a hooks array`);
				continue;
			}
			const { matcher } = group;
			if (matcher !== undefined && !isString(matcher)) {
				warn(`a ${event} group has a matcher that is not a string`);
				continue;
			}
			for (const raw of group.hooks) {
				const handler = parseHandler(raw, event);
				if (typeof handler === "string") warn(handler);
				else hooks.push({ event, ...(matcher === undefined ? {} : { matcher }), handler, origin });
			}
		}
	}
	return { hooks, diagnostics };
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(homedir(), ".claude");
}

async function readObject(
	path: string,
	diagnostics: ClaudeHookDiagnostic[],
	clean: (text: string) => string = (text) => text,
): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = JSON.parse(clean((await readFile(path, "utf8")).replace(/^\uFEFF/, "")));
		if (isObject(value)) return value;
		// The native format allows a plain array. The native loader reports every other shape.
		return undefined;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		diagnostics.push({ level: "warning", source: path, message: `Cannot read hooks from ${path}: ${String(error)}` });
		return undefined;
	}
}

interface SettingsSource extends ClaudeConfigFile {
	/** A Claude Code file, whose `disableAllHooks` applies only to Claude Code files. */
	foreign: boolean;
	anchor: string;
}

function settingsSources({ agentDir, cwd, projectTrusted, sources, env }: LoadClaudeHooksOptions): SettingsSource[] {
	const project = join(cwd, ".notagent-lite");
	const claude = claudeConfigDir(env);
	return [
		...(sources?.user
			? [{ path: join(claude, "settings.json"), source: "user_settings" as const, foreign: true, anchor: claude }]
			: []),
		{ path: join(agentDir, "hooks.json"), source: "user_settings", foreign: false, anchor: agentDir },
		{ path: join(agentDir, "settings.json"), source: "user_settings", foreign: false, anchor: agentDir },
		...(projectTrusted
			? [
					...(sources?.project
						? [
								{
									path: join(cwd, ".claude", "settings.json"),
									source: "project_settings" as const,
									foreign: true,
									anchor: cwd,
								},
								{
									path: join(cwd, ".claude", "settings.local.json"),
									source: "local_settings" as const,
									foreign: true,
									anchor: cwd,
								},
							]
						: []),
					{
						path: join(project, "hooks.json"),
						source: "project_settings" as const,
						foreign: false,
						anchor: cwd,
					},
					{ path: join(project, "settings.json"), source: "project_settings" as const, foreign: false, anchor: cwd },
				]
			: []),
	];
}

async function pluginHooks(root: string, agentDir: string, diagnostics: ClaudeHookDiagnostic[]) {
	const manifest = await readObject(join(root, ".claude-plugin", "plugin.json"), diagnostics);
	const name = isString(manifest?.name) && manifest.name ? manifest.name : basename(root);
	const origin = (source: string): ClaudeHookOrigin => ({
		kind: "plugin",
		source,
		name,
		pluginRoot: root,
		pluginData: join(agentDir, "plugin-data", name.replace(/[^A-Za-z0-9._-]/g, "-")),
		anchor: root,
	});
	const declared = manifest?.hooks;
	const entries: unknown[] = Array.isArray(declared) ? declared : [declared];
	const files = new Set([join(root, "hooks", "hooks.json")]);
	for (const entry of entries) if (isString(entry)) files.add(resolve(root, entry));
	const hooks: ClaudeHook[] = [];
	const add = (value: unknown, source: string) => {
		const parsed = parseClaudeHooks(value, origin(source));
		hooks.push(...parsed.hooks);
		diagnostics.push(...parsed.diagnostics);
	};
	for (const file of files) {
		const content = await readObject(file, diagnostics);
		// A file can hold only `modules`, which extend the interface of Claude Code itself.
		if (content && (content.hooks !== undefined || content.modules === undefined)) add(content.hooks, file);
	}
	for (const entry of entries)
		if (isObject(entry)) add(entry.hooks ?? entry, join(root, ".claude-plugin", "plugin.json"));
	return hooks;
}

function mergedList(current: string[] | undefined, value: unknown): string[] | undefined {
	return isStrings(value) ? [...new Set([...(current ?? []), ...value])] : current;
}

/** Loads every hook in Claude Code format, from the files of notagent-lite and the enabled Claude Code sources. */
export async function loadClaudeHooks(options: LoadClaudeHooksOptions): Promise<{
	config: ClaudeHookConfig;
	diagnostics: ClaudeHookDiagnostic[];
	/** Settings files that exist but cannot be read. */
	unreadable: ClaudeHookDiagnostic[];
}> {
	const diagnostics: ClaudeHookDiagnostic[] = [];
	const unreadable: ClaudeHookDiagnostic[] = [];
	const files = settingsSources(options);
	const loaded: { hooks: ClaudeHook[]; foreign: boolean }[] = [];
	let disabled = false;
	let foreignDisabled = false;
	let allowedHttpHookUrls: string[] | undefined;
	let httpHookAllowedEnvVars: string[] | undefined;
	for (const { path, foreign, anchor } of files) {
		const faults: ClaudeHookDiagnostic[] = [];
		const content = await readObject(path, faults, foreign ? undefined : options.cleanSettings);
		unreadable.push(...faults);
		// At the start the native loader and the settings manager report what they cannot read of our own files.
		if (foreign) diagnostics.push(...faults);
		if (!content) continue;
		if (typeof content.disableAllHooks === "boolean") {
			if (foreign) foreignDisabled = content.disableAllHooks;
			else disabled = content.disableAllHooks;
		}
		allowedHttpHookUrls = mergedList(allowedHttpHookUrls, content.allowedHttpHookUrls);
		httpHookAllowedEnvVars = mergedList(httpHookAllowedEnvVars, content.httpHookAllowedEnvVars);
		// An array is the native format.
		if (content.hooks === undefined || Array.isArray(content.hooks)) continue;
		const parsed = parseClaudeHooks(content.hooks, { kind: "settings", source: path, anchor });
		loaded.push({ hooks: parsed.hooks, foreign });
		diagnostics.push(...parsed.diagnostics);
	}
	for (const plugin of options.sources?.plugins ?? []) {
		const root = plugin.startsWith("~/") ? join(homedir(), plugin.slice(2)) : resolve(options.cwd, plugin);
		loaded.push({ hooks: await pluginHooks(root, options.agentDir, diagnostics), foreign: true });
	}
	const active = disabled ? [] : loaded.filter(({ foreign }) => !(foreign && foreignDisabled));
	return {
		config: {
			hooks: active.flatMap(({ hooks }) => hooks),
			...(allowedHttpHookUrls ? { allowedHttpHookUrls } : {}),
			...(httpHookAllowedEnvVars ? { httpHookAllowedEnvVars } : {}),
			files: files.map(({ path, source }) => ({ path, source })),
			...(disabled ? { disabled } : {}),
		},
		diagnostics,
		unreadable,
	};
}

/** Hooks in the frontmatter of a skill file. */
export function skillHooks(name: string, filePath: string, value: unknown, projectDir: string) {
	return parseClaudeHooks(value, {
		kind: "skill",
		source: filePath,
		name,
		pluginRoot: dirname(filePath),
		anchor: projectDir,
	});
}
