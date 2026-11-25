import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Minimatch } from "minimatch";
import {
	type AppMode,
	ConfigValueResolver,
	expandHome,
	FileCredentialStore,
	type ProjectTrustDecision,
	SettingsManager,
	type SourceInfo,
	TrustStore,
} from "../config/index.ts";
import type { SessionDependencies } from "../core/index.ts";
import { discoverAndLoadExtensions, ExtensionRunner, type InlineExtension } from "../extensions/index.ts";
import { builtinProviderFactories } from "../models/builtins.ts";
import { ModelRegistry, ModelRuntime, type ModelRuntimeOptions } from "../models/index.ts";
import { PackageManager } from "../packages/index.ts";
import { ResourceLoader } from "../resources/index.ts";
import type { SessionManager } from "../session/index.ts";
import { getBuiltInToolNames, getDefaultToolNames, resolveShellBackend, type ShellBackend } from "../tools/index.ts";
import { type Args, parseArgs } from "./args.ts";

export interface StartupOptions {
	argv: readonly string[];
	args: Args;
	cwd: string;
	agentDir: string;
	env: NodeJS.ProcessEnv;
	extensionFactories?: readonly InlineExtension[];
	modelOptions?: ModelRuntimeOptions;
	report: (message: string) => void;
	mode: AppMode;
}

const absolutePaths = (paths: string[] | undefined, base: string) =>
	paths?.map((path) => (path.startsWith("builtin:") ? path : resolve(base, expandHome(path))));

export async function createModels(startup: StartupOptions, cwd: string, signal: AbortSignal): Promise<ModelRuntime> {
	const { args, agentDir, env, mode, modelOptions = {} } = startup;
	const explicitOneShot = (mode === "print" || mode === "json") && args.model && args.listModels === undefined;
	const offline = args.offline || env.BPI_OFFLINE === "1";
	const models = await ModelRuntime.create({
		agentDir,
		credentials: new FileCredentialStore(agentDir, new ConfigValueResolver({ cwd, env })),
		...(explicitOneShot ? { providerFactories: builtinProviderFactories } : {}),
		...modelOptions,
		...(offline ? { allowModelNetwork: false, refreshOnCreate: false } : {}),
		signal,
	});
	const error = models.getError();
	if (error) startup.report(error);
	return models;
}

export function loadSettings(cwd: string, agentDir: string, trust: ProjectTrustDecision) {
	return SettingsManager.create(cwd, agentDir, { projectTrusted: trust === true });
}

function reportSettings(settings: SettingsManager, report: StartupOptions["report"]): void {
	for (const { path, scope, error } of settings.drainErrors()) report(`${path ?? scope}: ${error.message}`);
}

function configuredExtensions(settings: SettingsManager, cwd: string, agentDir: string) {
	function entries(paths: string[] | undefined, baseDir: string, scope: SourceInfo["scope"]) {
		return (absolutePaths(paths, baseDir) ?? []).map((path) => ({
			path,
			requiresTrust: scope === "project",
			sourceInfo: { path, source: "settings", scope, baseDir, origin: "top-level" as const },
		}));
	}
	return [
		...entries(settings.getProjectSettings().extensions, resolve(cwd, ".bpi"), "project"),
		...entries(settings.getGlobalSettings().extensions, agentDir, "user"),
	];
}

export async function loadExtensionsFor(
	startup: StartupOptions,
	cwd: string,
	settings: SettingsManager,
	models: ModelRuntime,
) {
	const { args, argv, agentDir, extensionFactories, report, env } = startup;
	const packageManager = new PackageManager({
		cwd,
		agentDir,
		settingsManager: settings,
		offline: args.offline || env.BPI_OFFLINE === "1",
	});
	const { resources: packages, diagnostics } =
		startup.mode !== "interactive" && args.noExtensions && args.noSkills && args.noPromptTemplates
			? { resources: [], diagnostics: [] }
			: await packageManager.resolveAll({ projectTrusted: settings.isProjectTrusted() });
	for (const { source, scope, message } of diagnostics) report(`${source ?? scope}: ${message}`);
	const loaded = await discoverAndLoadExtensions({
		cwd,
		agentDir,
		modelRuntime: models,
		codingAgentEntry: fileURLToPath(
			new URL(`../index.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url),
		),
		cliPaths: absolutePaths(args.extensions, startup.cwd),
		settingsPaths: [
			...configuredExtensions(settings, cwd, agentDir),
			...packages.filter(({ kind }) => kind === "extensions"),
		],
		trusted: settings.isProjectTrusted(),
		noExtensions: args.noExtensions,
		inlineExtensions: extensionFactories,
		flagValues: args.unknownFlags,
	});
	try {
		for (const { path, error } of loaded.errors) report(`Extension ${path}: ${error}`);
		const flags = new Map<string, { type: "boolean" | "string"; default?: boolean | string }>();
		for (const extension of loaded.extensions) {
			for (const [name, flag] of extension.flags) if (!flags.has(name)) flags.set(name, flag);
		}
		const parsed = parseArgs(argv, flags);
		if (parsed.diagnostics.length) throw new Error(parsed.diagnostics.join("\n"));
		for (const [name, flag] of flags) {
			const value = parsed.unknownFlags.get(name);
			loaded.runtime.baselineFlags.delete(name);
			loaded.runtime.flagValues.delete(name);
			if (value !== undefined) loaded.runtime.baselineFlags.set(name, value);
			const effective = value ?? flag.default;
			if (effective !== undefined) loaded.runtime.flagValues.set(name, effective);
		}
		// Publish the winning provider registrations for initial model selection. Core attaches
		// their lifetime to the session generation when it binds the same extension runner.
		for (const { value } of loaded.runtime.providers.pending) {
			if (value.kind === "native") models.registerNativeProvider(value.provider);
			else models.registerProvider(value.name, value.config);
		}
		for (const { value } of loaded.runtime.virtualModels.pending) models.registerVirtualModel(value);
		return { loaded, packages, parsed };
	} catch (error) {
		loaded.runtime.invalidate();
		throw error;
	}
}

interface GenerationOptions extends StartupOptions {
	session: SessionManager;
	settings: SettingsManager;
	signal: AbortSignal;
}

export async function buildServices(options: GenerationOptions) {
	const { args, agentDir, session, settings, signal, report } = options;
	const cwd = session.getCwd();
	reportSettings(settings, report);
	if (args.tuiMode) settings.applyOverrides({ tuiMode: args.tuiMode });
	if (args.verbose) settings.applyOverrides({ quietStartup: false });
	const models = await createModels(options, cwd, signal);
	let extensions: ExtensionRunner | undefined;
	try {
		const { loaded, packages, parsed } = await loadExtensionsFor(options, cwd, settings, models);
		extensions = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session, new ModelRegistry(models));
		const projectTrusted = settings.isProjectTrusted();
		const resources = new ResourceLoader({
			cwd,
			agentDir,
			projectTrusted,
			settingsManager: settings,
			additionalSkillPaths: absolutePaths(args.skills, options.cwd),
			additionalPromptTemplatePaths: absolutePaths(args.promptTemplates, options.cwd),
			noSkills: args.noSkills,
			noPromptTemplates: args.noPromptTemplates,
			noContextFiles: args.noContextFiles,
			systemPrompt: args.systemPrompt,
			appendSystemPrompt: args.appendSystemPrompt,
		});
		const shellPath = settings.getShellPath();
		const prefix = settings.getShellCommandPrefix();
		const packagePaths = {
			skillPaths: args.noSkills
				? []
				: packages
						.filter(({ kind }) => kind === "skills")
						.map(({ path, sourceInfo }) => ({ path, metadata: sourceInfo })),
			promptPaths: args.noPromptTemplates
				? []
				: packages
						.filter(({ kind }) => kind === "prompts")
						.map(({ path, sourceInfo }) => ({ path, metadata: sourceInfo })),
		};
		const [hookShell] = await Promise.all([
			resolveShellBackend({ shellPath }),
			packagePaths.skillPaths.length || packagePaths.promptPaths.length
				? resources.reload({ extensionPaths: packagePaths })
				: undefined,
		]);
		const shell: ShellBackend = prefix
			? { ...hookShell, run: (script, spawn) => hookShell.run(`${prefix}\n${script}`, spawn) }
			: hookShell;
		signal.throwIfAborted();
		const dependencies: SessionDependencies = {
			settings,
			models,
			resources,
			shell,
			hookShell,
			agentDir,
			projectTrusted,
			extensions,
		};
		return {
			dependencies,
			parsed,
			themePaths: [
				...(absolutePaths(args.themes, options.cwd) ?? []),
				...packages.filter(({ kind }) => kind === "themes").map(({ path }) => path),
			],
		};
	} catch (error) {
		extensions?.invalidate();
		await models.close();
		throw error;
	}
}

export function selectedTools(args: Args, dependencies: SessionDependencies): string[] | undefined {
	if (!args.tools && !args.noTools && !args.noBuiltinTools) return;
	const builtIns = getBuiltInToolNames(dependencies.shell);
	const extensions = dependencies.extensions?.getAllRegisteredTools() ?? [];
	const extensionDefaults = extensions
		.filter(
			({ definition }) =>
				definition.defaultActive !== false && [undefined, "direct", "model-only"].includes(definition.exposure),
		)
		.map(({ definition }) => definition.name);
	const defaults = [
		...(args.noTools || args.noBuiltinTools
			? []
			: (dependencies.settings.getDefaultTools() ?? [...getDefaultToolNames(dependencies.shell), "context_fold"])),
		...(args.noTools ? [] : extensionDefaults),
	];
	if (!args.tools) {
		suppressDefaultTools(extensions, new Set(defaults));
		return defaults;
	}
	const available = [...new Set([...builtIns, "context_fold", ...extensions.map(({ definition }) => definition.name)])];
	const modifiersOnly = args.tools.every((pattern) => /^[+-]/.test(pattern));
	const selected = new Set(modifiersOnly ? defaults : []);
	for (const pattern of args.tools) {
		const remove = pattern.startsWith("-");
		const match = new Minimatch(pattern.replace(/^[+-]/, ""), { nocase: true, nonegate: true, nocomment: true });
		const names = available.filter((name) => match.match(name));
		if (!names.length) throw new Error(`--tools: no tool matches "${pattern}".`);
		for (const name of names)
			if (remove) selected.delete(name);
			else selected.add(name);
	}
	suppressDefaultTools(extensions, selected);
	return [...selected];
}

function suppressDefaultTools(
	extensions: ReturnType<ExtensionRunner["getAllRegisteredTools"]>,
	selected: ReadonlySet<string>,
) {
	// Keep registrations available to the extension UI and explicit activation.
	for (const entry of extensions) {
		if (!selected.has(entry.definition.name) && entry.definition.defaultActive !== false)
			entry.definition = { ...entry.definition, defaultActive: false };
	}
}

export function getProjectTrust(cwd: string, { agentDir, args }: StartupOptions) {
	return new TrustStore(agentDir).resolveProjectTrust(cwd, { trustOverride: args.trust });
}
