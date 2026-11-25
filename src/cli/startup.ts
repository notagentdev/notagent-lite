import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Minimatch } from "minimatch";
import {
	type AppMode,
	ConfigValueResolver,
	expandHome,
	FileCredentialStore,
	type ProjectTrustContext,
	type ProjectTrustDecision,
	SettingsManager,
	type SourceInfo,
	TrustStore,
} from "../config/index.ts";
import type { SessionDependencies } from "../core/index.ts";
import type {
	createExtensionLoadScope,
	ExtensionRunner,
	ExtensionUIDialogOptions,
	InlineExtension,
} from "../extensions/index.ts";
import { ModelRuntime, type ModelRuntimeOptions } from "../models/index.ts";
import {
	createShellResolver,
	deferShellBackend,
	processHost,
	type ShellDiscovery,
	type ShellRunner,
} from "../process/index.ts";
import type { SessionManager } from "../session/index.ts";
import { type Args, parseArgs } from "./args.ts";
import type { TerminalStreams } from "./session.ts";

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
	platform?: NodeJS.Platform;
	shellDiscovery?: ShellDiscovery;
}

const absolutePaths = (paths: string[] | undefined, base: string) =>
	paths?.map((path) => (path.startsWith("builtin:") ? path : resolve(base, expandHome(path))));

export function configuredShell(startup: StartupOptions, cwd: string, shellPath?: string): ShellRunner {
	const { env, platform, shellDiscovery } = startup;
	const selection = { shellPath };
	const discover = createShellResolver(
		selection,
		platform,
		shellDiscovery ?? { ...processHost, cwd, env, arch: process.arch, access },
	);
	return deferShellBackend(discover, selection, platform);
}

export async function createModels(
	startup: StartupOptions,
	cwd: string,
	signal: AbortSignal,
	shell = configuredShell(startup, cwd),
): Promise<ModelRuntime> {
	const { args, agentDir, env, modelOptions = {} } = startup;
	const provider = explicitProvider(startup);
	const offline = args.offline || env.NOTAGENT_LITE_OFFLINE === "1";
	const configValues = { cwd, env, shell };
	const models = await ModelRuntime.create({
		agentDir,
		credentials: new FileCredentialStore(agentDir, new ConfigValueResolver(configValues), {
			isolatedProvider: provider !== undefined,
		}),
		...modelOptions,
		configValues,
		...(provider ? { selectedProvider: provider, allowModelNetwork: false, refreshOnCreate: false } : {}),
		...(offline ? { allowModelNetwork: false, refreshOnCreate: false } : {}),
		signal,
	});
	const error = models.getError();
	if (error) startup.report(error);
	return models;
}

function explicitProvider({ args, mode }: StartupOptions): string | undefined {
	if ((mode !== "print" && mode !== "json") || !args.model || args.listModels !== undefined || args.help) return;
	return args.provider?.trim().toLowerCase();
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
		...entries(settings.getProjectSettings().extensions, resolve(cwd, ".notagent-lite"), "project"),
		...entries(settings.getGlobalSettings().extensions, agentDir, "user"),
	];
}

type ExtensionLoadScope = ReturnType<typeof createExtensionLoadScope>;

async function discoverExtensionsFor(
	startup: StartupOptions,
	cwd: string,
	settings: SettingsManager,
	models: ModelRuntime | undefined,
	scope: ExtensionLoadScope | undefined,
	preTrust = false,
) {
	const { args, argv, agentDir, extensionFactories, report, env } = startup;
	const [{ discoverAndLoadExtensions }, { PackageManager }] = await Promise.all([
		import("../extensions/index.ts"),
		import("../packages/index.ts"),
	]);
	const packageManager = new PackageManager({
		cwd,
		agentDir,
		settingsManager: settings,
		offline: args.offline || env.NOTAGENT_LITE_OFFLINE === "1",
	});
	const { resources: packages, diagnostics } =
		args.noExtensions && (preTrust || (startup.mode !== "interactive" && args.noSkills && args.noPromptTemplates))
			? { resources: [], diagnostics: [] }
			: await packageManager.resolveAll({ projectTrusted: settings.isProjectTrusted() });
	for (const { source, scope, message } of diagnostics) report(`${source ?? scope}: ${message}`);
	const loaded = await discoverAndLoadExtensions({
		cwd,
		agentDir,
		modelRuntime: models,
		resolveFlag: (name, flag) => parseArgs(argv, new Map([[name, flag]])).unknownFlags.get(name),
		codingAgentEntry: fileURLToPath(
			import.meta.url.endsWith(".ts") ? new URL("../index.ts", import.meta.url) : import.meta.resolve("notagent-lite"),
		),
		cliPaths: absolutePaths(args.extensions, startup.cwd),
		settingsPaths: [
			...configuredExtensions(settings, cwd, agentDir),
			...packages.filter(({ kind }) => kind === "extensions"),
		],
		trusted: settings.isProjectTrusted(),
		preTrust,
		scope,
		noExtensions: args.noExtensions,
		inlineExtensions: extensionFactories,
	});
	return { loaded, packages };
}

export async function loadExtensionsFor(
	startup: StartupOptions,
	cwd: string,
	settings: SettingsManager,
	models: ModelRuntime,
	scope?: ExtensionLoadScope,
) {
	const { args, argv, report } = startup;
	const { loaded, packages } = await discoverExtensionsFor(startup, cwd, settings, models, scope);
	try {
		for (const { path, error } of loaded.errors) report(`Extension ${path}: ${error}`);
		const flags = new Map<string, { type: "boolean" | "string"; default?: boolean | string; description?: string }>();
		for (const extension of loaded.extensions) {
			for (const [name, flag] of extension.flags) if (!flags.has(name)) flags.set(name, flag);
		}
		const parsed = parseArgs(argv, flags);
		if (!args.help && parsed.diagnostics.length) throw new Error(parsed.diagnostics.join("\n"));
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
		const provider = explicitProvider(startup);
		for (const { value } of loaded.runtime.providers.pending) {
			const id = value.kind === "native" ? value.provider.id : value.name;
			if (provider && id.toLowerCase() !== provider) continue;
			if (value.kind === "native") models.registerNativeProvider(value.provider);
			else models.registerProvider(value.name, value.config);
		}
		for (const { value } of loaded.runtime.virtualModels.pending) {
			if (!provider || value.provider.toLowerCase() === provider) models.registerVirtualModel(value);
		}
		return { loaded, packages, parsed, flags };
	} catch (error) {
		loaded.runtime.invalidate();
		throw error;
	}
}

interface GenerationOptions extends StartupOptions {
	session: SessionManager;
	settings: SettingsManager;
	trust: Awaited<ReturnType<typeof getProjectTrust>>;
	signal: AbortSignal;
}

export async function buildServices(options: GenerationOptions) {
	const { args, agentDir, session, settings, signal, report, trust } = options;
	const cwd = session.getCwd();
	const [{ ResourceLoader }, { loadHooks }, { ExtensionRunner }, { ModelRegistry }] = await Promise.all([
		import("../resources/index.ts"),
		import("../hooks/index.ts"),
		import("../extensions/index.ts"),
		import("../models/index.ts"),
	]);
	reportSettings(settings, report);
	if (args.useTheme) settings.applyOverrides({ theme: args.useTheme });
	if (args.tuiMode) settings.applyOverrides({ tuiMode: args.tuiMode });
	if (args.verbose) settings.applyOverrides({ quietStartup: false });
	const hookShell = configuredShell(options, cwd, settings.getShellPath());
	const models = await createModels(options, cwd, signal, hookShell);
	let extensions: ExtensionRunner | undefined;
	try {
		const { loaded, packages, parsed } = await loadExtensionsFor(options, cwd, settings, models, trust.extensionScope);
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
		const [hookConfig] = await Promise.all([
			loadHooks({ agentDir, cwd, projectTrusted }),
			packagePaths.skillPaths.length || packagePaths.promptPaths.length
				? resources.reload({ extensionPaths: packagePaths })
				: undefined,
		]);
		const shell: ShellRunner = prefix
			? { ...hookShell, run: (script, spawn) => hookShell.run(`${prefix}\n${script}`, spawn) }
			: hookShell;
		signal.throwIfAborted();
		const dependencies: SessionDependencies = {
			settings,
			models,
			resources,
			shell,
			hookShell,
			hooks: hookConfig.hooks,
			agentDir,
			projectTrusted,
			extensions,
		};
		return {
			dependencies,
			parsed,
			hookDiagnostics: hookConfig.diagnostics,
			themePaths: [
				...(absolutePaths(args.themes, options.cwd) ?? []),
				...(args.noThemes ? [] : packages.filter(({ kind }) => kind === "themes").map(({ path }) => path)),
			],
		};
	} catch (error) {
		extensions?.invalidate();
		await models.close();
		throw error;
	}
}

export async function selectedTools(args: Args, dependencies: SessionDependencies): Promise<string[] | undefined> {
	if (!args.tools && !args.excludeTools && !args.noTools && !args.noBuiltinTools) return;
	const { getBuiltInToolNames, getDefaultToolNames } = await import("../tools/index.ts");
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
	const available = [...new Set([...builtIns, "context_fold", ...extensions.map(({ definition }) => definition.name)])];
	const tools = args.tools ?? [];
	const modifierCount = tools.filter((name) => /^[+-]/.test(name)).length;
	if (modifierCount && modifierCount !== tools.length)
		throw new Error("--tools cannot mix plain names with +name or -name modifiers.");
	const selected = new Set(!args.tools || modifierCount ? defaults : []);
	for (const tool of tools) {
		const name = modifierCount ? tool.slice(1) : tool;
		if (!available.includes(name)) throw new Error(`--tools: no tool matches "${tool}".`);
		if (tool.startsWith("-")) selected.delete(name);
		else selected.add(name);
	}
	for (const pattern of args.excludeTools ?? []) {
		const match = new Minimatch(pattern, { nonegate: true, nocomment: true });
		for (const name of selected) if (match.match(name)) selected.delete(name);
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

export async function getProjectTrust(
	cwd: string,
	startup: StartupOptions,
	signal: AbortSignal,
	ui?: ProjectTrustContext["ui"],
	prompt?: () => Promise<boolean | undefined>,
) {
	const { agentDir, args, mode, report } = startup;
	let global: Promise<SettingsManager> | undefined;
	const globalSettings = () => (global ??= loadSettings(cwd, agentDir, null));
	let extensionScope: ExtensionLoadScope | undefined;
	const { hasTrustRequiringProjectResources } = await import("../resources/index.ts");
	const trust = await new TrustStore(agentDir).resolve(cwd, {
		hasResources: await hasTrustRequiringProjectResources(cwd, agentDir),
		trustOverride: args.trust,
		decideWithExtensions: async () => {
			signal.throwIfAborted();
			if (
				args.noExtensions &&
				!args.extensions?.some((path) => !path.startsWith("builtin:")) &&
				!startup.extensionFactories?.some((entry) => typeof entry === "function" || !entry.builtin)
			)
				return;
			const { createExtensionLoadScope, createNoopUI, emitProjectTrustEvent } = await import("../extensions/index.ts");
			extensionScope = createExtensionLoadScope();
			const { loaded } = await discoverExtensionsFor(
				startup,
				cwd,
				await globalSettings(),
				undefined,
				extensionScope,
				true,
			);
			try {
				signal.throwIfAborted();
				const { result, errors } = await emitProjectTrustEvent(
					loaded,
					{ type: "project_trust", cwd },
					{
						cwd,
						mode: mode === "interactive" ? "tui" : mode,
						hasUI: mode === "interactive" && ui !== undefined,
						ui: ui ?? createNoopUI(),
					},
				);
				for (const { extensionPath, error } of errors) report(`Extension ${extensionPath} (project_trust): ${error}`);
				signal.throwIfAborted();
				return result;
			} finally {
				loaded.runtime.invalidate();
			}
		},
		defaultProjectTrust: async () => (await globalSettings()).getDefaultProjectTrust(),
		prompt:
			mode === "interactive" && prompt
				? async () => {
						const result = await prompt();
						signal.throwIfAborted();
						return result;
					}
				: undefined,
	});
	return { ...trust, extensionScope };
}

export function terminalTrustUI(
	terminal: TerminalStreams,
	signal: AbortSignal,
	report: StartupOptions["report"],
): ProjectTrustContext["ui"] {
	const read = async (message: string, options?: ExtensionUIDialogOptions) => {
		const { ask } = await import("./session.ts");
		const signals = [signal];
		if (options?.signal) signals.push(options.signal);
		if (options?.timeout !== undefined) signals.push(AbortSignal.timeout(options.timeout));
		const dialogSignal = AbortSignal.any(signals);
		try {
			return await ask(terminal, message, dialogSignal);
		} catch (error) {
			signal.throwIfAborted();
			if (!dialogSignal.aborted) throw error;
			return "";
		}
	};
	return {
		async select(title, choices, options) {
			const list = choices.map((choice, index) => `  ${index + 1}. ${choice}`).join("\n");
			const answer = (await read(`${title}\n${list}\nChoice (Enter cancels): `, options)).trim();
			return /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
		},
		async confirm(title, message, options) {
			return /^(y|yes)$/i.test((await read(`${title}${message ? `\n${message}` : ""} [y/N] `, options)).trim());
		},
		async input(title, placeholder, options) {
			return (await read(`${title}${placeholder ? ` (${placeholder})` : ""}: `, options)) || undefined;
		},
		notify: report,
	};
}

export function describeProjectTrust(trust: Awaited<ReturnType<TrustStore["resolve"]>>): string {
	const { decision, source } = trust;
	const status = decision === null ? "Undecided" : decision ? "Trusted" : "Untrusted";
	switch (source.kind) {
		case "saved":
			return `${status} · ${source.inherited ? "parent folder" : "this directory"} (${source.path})`;
		case "invocation":
			return `${status} · command-line flag for this invocation`;
		case "extension":
			return `${status} · extension decision`;
		case "default":
			return `${status} · defaultProjectTrust`;
		case "undecided":
			return status;
	}
}
