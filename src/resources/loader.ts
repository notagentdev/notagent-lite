import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings, SettingsManager, SourceInfo } from "../config/index.ts";
import { CONFIG_DIR_NAME } from "../config/index.ts";
import { loadProjectContextFiles } from "./context-files.ts";
import type { DiscoveryOptions, DiscoverySnapshot, ResourceDirectory, ResourcePath } from "./discovery.ts";
import {
	conventionalPaths,
	conventionalSkillPaths,
	entryKind,
	localPaths,
	pathKey,
	readOptionalText,
	resolveResourcePath,
	SYSTEM_PROMPT_FILES,
	sourceInfo,
	warn,
} from "./discovery.ts";
import { discoverPromptTemplatesSnapshot } from "./prompt-templates.ts";
import { discoverSkillsSnapshot } from "./skills.ts";
import type {
	ContextFile,
	DefaultResourceLoaderOptions,
	PromptTemplate,
	ResourceDiagnostic,
	ResourceExtensionPaths,
	Skill,
	SlashCommandInfo,
} from "./types.ts";

export type TextResourcePaths = Pick<ResourceExtensionPaths, "skillPaths" | "promptPaths">;

export type ResourceLoaderOptions = DiscoveryOptions &
	Pick<
		DefaultResourceLoaderOptions,
		| "additionalSkillPaths"
		| "additionalPromptTemplatePaths"
		| "noSkills"
		| "noPromptTemplates"
		| "noContextFiles"
		| "systemPrompt"
		| "appendSystemPrompt"
		| "skillsOverride"
		| "promptsOverride"
		| "agentsFilesOverride"
		| "systemPromptOverride"
		| "appendSystemPromptOverride"
	> & { settingsManager?: Pick<SettingsManager, "getGlobalSettings" | "getProjectSettings"> };

export interface TextResourceReloadOptions {
	projectTrusted?: boolean;
	/** Current contributions from resources_discover. Omit to retain the previous contributions. */
	extensionPaths?: TextResourcePaths;
}

type SourcedContextFile = ContextFile & { sourceInfo: SourceInfo };
type SystemText = { content: string; sourceInfo?: SourceInfo };

function pathsFor(
	directory: ResourceDirectory,
	options: ResourceLoaderOptions,
	global: Settings,
	project: Settings,
	extensionPaths: TextResourcePaths,
	defaults: ResourcePath[],
): ResourcePath[] {
	const skill = directory === "skills";
	const projectDir = join(options.cwd, CONFIG_DIR_NAME);
	const extra = skill ? options.additionalSkillPaths : options.additionalPromptTemplatePaths;
	const contributed = skill ? extensionPaths.skillPaths : extensionPaths.promptPaths;
	const settings = (skill ? options.noSkills : options.noPromptTemplates)
		? []
		: [
				...defaults,
				...localPaths(
					project[directory] ?? [],
					projectDir,
					{ source: "local", scope: "project", origin: "top-level" },
					options.homeDir,
				),
				...localPaths(
					global[directory] ?? [],
					options.agentDir,
					{ source: "local", scope: "user", origin: "top-level" },
					options.homeDir,
				),
			];
	return [
		...settings,
		...localPaths(extra ?? [], options.cwd, undefined, options.homeDir),
		...(contributed ?? []).flatMap(({ path, metadata }) => localPaths([path], options.cwd, metadata, options.homeDir)),
	];
}

async function discoverSystemText(
	name: string,
	options: ResourceLoaderOptions,
	diagnostics: ResourceDiagnostic[],
): Promise<SystemText | undefined> {
	const dirs = options.projectTrusted ? [join(options.cwd, CONFIG_DIR_NAME), options.agentDir] : [options.agentDir];
	for (const dir of dirs) {
		const path = join(dir, name);
		const file = await entryKind(path, diagnostics, true);
		if (!file) continue;
		if (!file.isFile()) {
			warn(diagnostics, path, "Expected a system prompt file");
			continue;
		}
		const content = await readOptionalText(path, diagnostics);
		if (content !== undefined) {
			const scope = dir === options.agentDir ? "user" : "project";
			return { content, sourceInfo: sourceInfo(path, dir, { source: "local", scope, origin: "top-level" }) };
		}
	}
	return undefined;
}

async function resolveSystemText(
	input: string,
	options: ResourceLoaderOptions,
	diagnostics: ResourceDiagnostic[],
): Promise<SystemText> {
	if (!input || /[\r\n\0]/.test(input)) return { content: input };
	let path: string;
	try {
		path = resolveResourcePath(input, options.cwd, options.homeDir);
	} catch (error) {
		warn(diagnostics, input, error);
		return { content: input };
	}
	// A CLI option can contain literal prose. An absent file or a name longer than the filesystem permits is normal.
	try {
		if (!(await stat(path)).isFile()) return { content: input };
	} catch (error) {
		if (
			!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(String(error.code)))
		) {
			warn(diagnostics, path, error);
		}
		return { content: input };
	}
	const content = await readOptionalText(path, diagnostics);
	if (content === undefined) return { content: input };
	return {
		content,
		sourceInfo: sourceInfo(path, dirname(path), { source: "local", scope: "temporary", origin: "top-level" }),
	};
}

async function loadSystemText(options: ResourceLoaderOptions, diagnostics: ResourceDiagnostic[]) {
	const system =
		options.systemPrompt === undefined
			? await discoverSystemText(SYSTEM_PROMPT_FILES.system, options, diagnostics)
			: await resolveSystemText(options.systemPrompt, options, diagnostics);
	const append: (SystemText | undefined)[] = [];
	if (options.appendSystemPrompt === undefined) {
		append.push(await discoverSystemText(SYSTEM_PROMPT_FILES.append, options, diagnostics));
	} else {
		for (const input of options.appendSystemPrompt) {
			append.push(await resolveSystemText(input, options, diagnostics));
		}
	}
	return { system, append: append.flatMap((item) => (item?.content ? [item] : [])) };
}

export function getResourceCommands(prompts: PromptTemplate[], skills: Skill[]): SlashCommandInfo[] {
	return [
		...prompts.map(
			({ name, description, sourceInfo }): SlashCommandInfo => ({ name, description, source: "prompt", sourceInfo }),
		),
		...skills.map(
			({ name, description, sourceInfo }): SlashCommandInfo => ({
				name: `skill:${name}`,
				description,
				source: "skill",
				sourceInfo,
			}),
		),
	];
}

async function loadContext(options: ResourceLoaderOptions) {
	const diagnostics: ResourceDiagnostic[] = [];
	const base = {
		agentsFiles: options.noContextFiles ? [] : await loadProjectContextFiles(options, diagnostics),
	};
	const { agentsFiles } = options.agentsFilesOverride?.(base) ?? base;
	const files = agentsFiles.map((file): SourcedContextFile => {
		const dir = dirname(file.path);
		const scope = pathKey(dir) === pathKey(options.agentDir) ? "user" : "project";
		return { ...file, sourceInfo: sourceInfo(file.path, dir, { source: "local", scope, origin: "top-level" }) };
	});
	return { files, diagnostics };
}

async function resourcePaths(options: ResourceLoaderOptions, extensionPaths: TextResourcePaths) {
	const global = options.settingsManager?.getGlobalSettings() ?? {};
	const project = options.projectTrusted ? (options.settingsManager?.getProjectSettings() ?? {}) : {};
	const skillWarnings: ResourceDiagnostic[] = [];
	const defaultSkills = options.noSkills ? [] : await conventionalSkillPaths(options, skillWarnings);
	return {
		skills: pathsFor("skills", options, global, project, extensionPaths, defaultSkills),
		prompts: pathsFor("prompts", options, global, project, extensionPaths, conventionalPaths(options, "prompts")),
		skillWarnings,
	};
}

async function loadSkills(
	options: ResourceLoaderOptions,
	paths: ResourcePath[],
	previous?: DiscoverySnapshot<Skill>,
	warnings?: readonly ResourceDiagnostic[],
) {
	const { items, diagnostics, snapshot } = await discoverSkillsSnapshot(paths, previous, warnings);
	const result = { skills: items, diagnostics };
	return { result: options.skillsOverride?.(result) ?? result, snapshot };
}

async function loadPrompts(
	options: ResourceLoaderOptions,
	paths: ResourcePath[],
	previous?: DiscoverySnapshot<PromptTemplate>,
) {
	const { items, diagnostics, snapshot } = await discoverPromptTemplatesSnapshot(paths, previous);
	const result = { prompts: items, diagnostics };
	return { result: options.promptsOverride?.(result) ?? result, snapshot };
}

async function loadResources(options: ResourceLoaderOptions, paths: Awaited<ReturnType<typeof resourcePaths>>) {
	const systemDiagnostics: ResourceDiagnostic[] = [];
	const [skills, prompts, context, { system, append }] = await Promise.all([
		loadSkills(options, paths.skills, undefined, paths.skillWarnings),
		loadPrompts(options, paths.prompts),
		loadContext(options),
		loadSystemText(options, systemDiagnostics),
	]);
	const appendContent = append.map(({ content }) => content);
	return {
		skills,
		prompts,
		context,
		systemPrompt: options.systemPromptOverride ? options.systemPromptOverride(system?.content) : system?.content,
		systemPromptSource: system?.sourceInfo,
		appendSystemPrompt: options.appendSystemPromptOverride?.(appendContent) ?? appendContent,
		appendSystemPromptSources: append.flatMap(({ sourceInfo }) => (sourceInfo ? [sourceInfo] : [])),
		systemDiagnostics,
	};
}

/** Reloads text resources as a single snapshot. Settings and extension discovery are owned by the caller. */
export class ResourceLoader {
	private options: ResourceLoaderOptions;
	private extensionPaths: TextResourcePaths = {};
	private snapshot?: Awaited<ReturnType<typeof loadResources>>;
	private pending = Promise.resolve();

	constructor(options: ResourceLoaderOptions) {
		const { cwd, agentDir, homeDir } = options;
		this.options = {
			...options,
			cwd: resolveResourcePath(cwd, undefined, homeDir),
			agentDir: resolveResourcePath(agentDir, undefined, homeDir),
		};
	}

	getSkills() {
		return this.snapshot?.skills.result ?? { skills: [], diagnostics: [] };
	}

	getPrompts() {
		return this.snapshot?.prompts.result ?? { prompts: [], diagnostics: [] };
	}

	getContextFiles(): SourcedContextFile[] {
		return this.snapshot?.context.files ?? [];
	}

	getAgentsFiles(): { agentsFiles: ContextFile[] } {
		return { agentsFiles: this.getContextFiles().map(({ path, content }) => ({ path, content })) };
	}

	getSystemPrompt(): string | undefined {
		return this.snapshot?.systemPrompt;
	}

	getSystemPromptSource(): SourceInfo | undefined {
		return this.snapshot?.systemPromptSource;
	}

	getAppendSystemPrompt(): string[] {
		return this.snapshot?.appendSystemPrompt ?? [];
	}

	getAppendSystemPromptSources(): SourceInfo[] {
		return this.snapshot?.appendSystemPromptSources ?? [];
	}

	getDiagnostics(): ResourceDiagnostic[] {
		return [
			...(this.snapshot?.context.diagnostics ?? []),
			...this.getSkills().diagnostics,
			...this.getPrompts().diagnostics,
			...(this.snapshot?.systemDiagnostics ?? []),
		];
	}

	getCommands(): SlashCommandInfo[] {
		return getResourceCommands(this.getPrompts().prompts, this.getSkills().skills);
	}

	private enqueue(work: () => Promise<void>): Promise<void> {
		this.pending = this.pending.then(work, work);
		return this.pending;
	}

	private async replace(options: ResourceLoaderOptions, extensionPaths: TextResourcePaths): Promise<void> {
		const contributions = {
			skillPaths: this.appendPaths([], extensionPaths.skillPaths),
			promptPaths: this.appendPaths([], extensionPaths.promptPaths),
		};
		const paths = await resourcePaths(options, contributions);
		const snapshot = await loadResources(options, paths);
		this.options = options;
		this.extensionPaths = contributions;
		this.snapshot = snapshot;
	}

	reload(options: TextResourceReloadOptions = {}): Promise<void> {
		return this.enqueue(() =>
			this.replace(
				{
					...this.options,
					projectTrusted: options.projectTrusted ?? this.options.projectTrusted,
				},
				options.extensionPaths ?? this.extensionPaths,
			),
		);
	}

	private appendPaths(current: NonNullable<TextResourcePaths["skillPaths"]>, added: TextResourcePaths["skillPaths"]) {
		const key = (path: string) =>
			path ? pathKey(resolveResourcePath(path.trim(), this.options.cwd, this.options.homeDir)) : "";
		const seen = new Set(current.map(({ path }) => key(path)));
		const next = (added ?? []).filter(({ path }) => {
			const normalized = key(path);
			if (seen.has(normalized)) return false;
			seen.add(normalized);
			return true;
		});
		return next.length ? [...current, ...next] : current;
	}

	extendResources(paths: TextResourcePaths): Promise<void> {
		return this.enqueue(async () => {
			const oldSkills = this.extensionPaths.skillPaths ?? [];
			const oldPrompts = this.extensionPaths.promptPaths ?? [];
			const skillPaths = this.appendPaths(oldSkills, paths.skillPaths);
			const promptPaths = this.appendPaths(oldPrompts, paths.promptPaths);
			const snapshot = this.snapshot;
			if (!snapshot) return this.replace(this.options, { skillPaths, promptPaths });

			const toPaths = (entries: typeof skillPaths) =>
				entries.flatMap(({ path, metadata }) => localPaths([path], this.options.cwd, metadata, this.options.homeDir));
			const [skills, prompts] = await Promise.all([
				skillPaths === oldSkills
					? snapshot.skills
					: loadSkills(this.options, toPaths(skillPaths.slice(oldSkills.length)), snapshot.skills.snapshot),
				promptPaths === oldPrompts
					? snapshot.prompts
					: loadPrompts(this.options, toPaths(promptPaths.slice(oldPrompts.length)), snapshot.prompts.snapshot),
			]);
			this.snapshot = { ...snapshot, skills, prompts };
			this.extensionPaths = { skillPaths, promptPaths };
		});
	}
}
