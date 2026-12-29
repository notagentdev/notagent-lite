import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AppMode,
	blankComments,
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
	ExtensionDiscoveryResult,
	ExtensionFlag,
	ExtensionRunner,
	ExtensionUIDialogOptions,
	InlineExtension,
	preloadProjectTrustExtensions,
} from "../extensions/index.ts";
import { ModelRuntime, type ModelRuntimeOptions } from "../models/index.ts";
import type { PackageResolution } from "../packages/index.ts";
import {
	createShellResolver,
	deferShellBackend,
	findGitBash,
	processHost,
	type ShellDiscovery,
	type ShellRunner,
	type ShellSettings,
} from "../process/index.ts";
import type { SessionManager } from "../session/index.ts";
import type { SessionShell } from "../tools/index.ts";
import { type Args, parseArgs } from "./args.ts";
import { startupBuiltins, toolExclusions, toolSelection } from "./builtins.ts";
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
	loadTrustExtensions?: boolean;
}

const absolutePaths = (paths: string[] | undefined, base: string) =>
	paths?.map((path) => (/^-?builtin:/.test(path) ? path : resolve(base, expandHome(path))));

export function configuredShell(startup: StartupOptions, cwd: string, shellPath?: string): ShellRunner {
	const settings = { shellPath };
	return deferShellBackend(
		createShellResolver(settings, startup.platform, discoveryFor(startup, cwd)),
		settings,
		startup.platform,
	);
}

type ShellStartup = Pick<StartupOptions, "env" | "platform" | "shellDiscovery">;

function discoveryFor({ env, shellDiscovery }: ShellStartup, cwd: string): ShellDiscovery {
	return shellDiscovery ?? { ...processHost, cwd, env, arch: process.arch, access };
}

function withShellPrefix(backend: ShellRunner, prefix: string | undefined): ShellRunner {
	return prefix ? { ...backend, run: (script, spawn) => backend.run(`${prefix}\n${script}`, spawn) } : backend;
}

export async function configuredSessionShell(
	startup: ShellStartup,
	cwd: string,
	{ shell, shellPath, shellCommandPrefix }: ShellSettings,
): Promise<{ shell: SessionShell; hookShell: ShellRunner }> {
	const platform = startup.platform ?? process.platform;
	const io = discoveryFor(startup, cwd);
	const selection = { shell, shellPath };
	const resolveHookShell = createShellResolver(selection, platform, io);
	const hookShell = deferShellBackend(resolveHookShell, selection, platform);
	if (platform === "win32" && shell === undefined && shellPath === undefined) {
		const gitBash = await findGitBash(io);
		if (gitBash) {
			const powerShell = await resolveHookShell().catch(() => undefined);
			const primary = { shell: "bash", shellPath: gitBash, shellCommandPrefix };
			return {
				shell: {
					...deferShellBackend(createShellResolver(primary, platform, io), primary, platform),
					secondaryPowerShell: powerShell && withShellPrefix(powerShell, shellCommandPrefix),
				},
				hookShell,
			};
		}
	}
	return {
		shell: withShellPrefix(hookShell, shellCommandPrefix),
		hookShell,
	};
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
		// Servers such as Ollama and LM Studio list their models only when asked, and no catalog is cached on disk,
		// so the configured dynamic providers are asked at startup. Static providers make no request; a local server
		// that is not running answers at once.
		allowModelNetwork: true,
		modelRefreshTimeoutMs: MODEL_REFRESH_TIMEOUT_MS,
		...modelOptions,
		configValues,
		...(provider ? { selectedProvider: provider } : {}),
		...(offline ? { allowModelNetwork: false, refreshOnCreate: false } : {}),
		signal,
	});
	const error = models.getError();
	if (error) startup.report(error);
	return models;
}

/** How long startup waits for dynamic model catalogs. */
const MODEL_REFRESH_TIMEOUT_MS = 15_000;

function explicitProvider({ args, mode }: StartupOptions): string | undefined {
	if ((mode !== "print" && mode !== "json") || !args.model || args.listModels !== undefined || args.help) return;
	return args.provider?.trim().toLowerCase();
}

export function loadSettings(cwd: string, agentDir: string, trust: ProjectTrustDecision) {
	return SettingsManager.create(cwd, agentDir, { projectTrusted: trust === true });
}

export function reportSettings(settings: SettingsManager, report: StartupOptions["report"]): void {
	for (const { error } of settings.drainErrors()) report(error.message);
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

async function resolvePackages(startup: StartupOptions, cwd: string, settings: SettingsManager) {
	const { args, agentDir, env } = startup;
	if (args.noExtensions && startup.mode !== "interactive" && args.noSkills && args.noPromptTemplates)
		return { resources: [], diagnostics: [] };
	const { PackageManager } = await import("../packages/index.ts");
	return new PackageManager({
		cwd,
		agentDir,
		settingsManager: settings,
		offline: args.offline || env.NOTAGENT_LITE_OFFLINE === "1",
	}).resolveAll({ projectTrusted: settings.isProjectTrusted() });
}

function discoverExtensionsFor(
	startup: StartupOptions,
	cwd: string,
	settings: SettingsManager,
	scope: ExtensionLoadScope,
	packages: PackageResolution["resources"],
	inlineExtensions = startup.extensionFactories,
) {
	const { args, argv, agentDir } = startup;
	const options = {
		cwd,
		agentDir,
		resolveFlag: (name: string, flag: ExtensionFlag) => parseArgs(argv, new Map([[name, flag]])).unknownFlags.get(name),
		codingAgentEntry: fileURLToPath(
			import.meta.url.endsWith(".ts") ? new URL("../index.ts", import.meta.url) : import.meta.resolve("notagent-lite"),
		),
		cliPaths: absolutePaths(args.extensions, startup.cwd),
		settingsPaths: [
			...configuredExtensions(settings, cwd, agentDir),
			...packages.filter(({ kind }) => kind === "extensions"),
		],
		scope,
		noExtensions: args.noExtensions,
		autoloadBuiltins: !args.noExtensions,
		inlineExtensions,
	};
	return { options, discover: () => scope.discover(options).discover(settings.isProjectTrusted()) };
}

interface PreloadedExtensions {
	loader: Awaited<ReturnType<typeof preloadProjectTrustExtensions>>;
	scope: ExtensionLoadScope;
	packages: PackageResolution;
	discovery: ExtensionDiscoveryResult;
}

export async function loadExtensionsFor(
	startup: StartupOptions,
	cwd: string,
	settings: SettingsManager,
	models: ModelRuntime,
	preloaded?: PreloadedExtensions,
) {
	const { args, argv, report } = startup;
	const { createExtensionLoadScope, loadExtensions } = await import("../extensions/index.ts");
	const scope = preloaded?.scope ?? createExtensionLoadScope();
	// A project package declaration can replace or filter an identically named user package.
	const packages =
		preloaded && !settings.getProjectSettings().packages?.length
			? preloaded.packages
			: await resolvePackages(startup, cwd, settings);
	const packageMessages = new Set(
		[...(preloaded?.packages.diagnostics ?? []), ...packages.diagnostics].map(
			({ source, scope, message }) => `${source ?? scope}: ${message}`,
		),
	);
	for (const message of packageMessages) report(message);
	const supplied = startup.extensionFactories ?? [];
	const bundled = await startupBuiltins(startup, models);
	// Preserve the identities of factories already staged for the project trust decision.
	const inlineExtensions = [
		...supplied,
		...bundled.filter(
			({ name }) => !supplied.some((entry) => typeof entry !== "function" && entry.builtin && entry.name === name),
		),
	];
	const { options, discover } = discoverExtensionsFor(
		startup,
		cwd,
		settings,
		scope,
		packages.resources,
		inlineExtensions,
	);
	const { entries, errors } = preloaded && !settings.isProjectTrusted() ? preloaded.discovery : await discover();
	const loaded = preloaded
		? await preloaded.loader.load(entries, models, inlineExtensions)
		: await loadExtensions(entries, { ...options, modelRuntime: models });

	try {
		const messages = new Set(
			[...(preloaded?.discovery.errors ?? []), ...errors, ...loaded.errors].map(
				({ path, error }) => `Extension ${path}: ${error}`,
			),
		);
		for (const message of messages) report(message);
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
		return { loaded, packages: packages.resources, parsed, flags };
	} catch (error) {
		loaded.runtime.invalidate();
		throw error;
	}
}

interface GenerationOptions extends StartupOptions {
	session: SessionManager;
	trust: Awaited<ReturnType<typeof getProjectTrust>>;
	signal: AbortSignal;
}

export async function buildServices(options: GenerationOptions) {
	const { args, agentDir, session, signal, report, trust } = options;
	const { settings, preloaded } = trust;
	const cwd = session.getCwd();
	let extensions: ExtensionRunner | undefined;
	let models: ModelRuntime | undefined;
	let loadedRuntime: Awaited<ReturnType<typeof loadExtensionsFor>>["loaded"]["runtime"] | undefined;
	const abortLoad = () => preloaded?.loader.invalidate();
	signal.addEventListener("abort", abortLoad, { once: true });
	try {
		signal.throwIfAborted();
		const [{ ResourceLoader }, { loadHooks }, { ExtensionRunner }, { ModelRegistry }, { loadConfiguredClaudeHooks }] =
			await Promise.all([
				import("../resources/index.ts"),
				import("../hooks/index.ts"),
				import("../extensions/index.ts"),
				import("../models/index.ts"),
				import("../core/index.ts"),
			]);
		reportSettings(settings, report);
		if (args.useTheme) settings.applyOverrides({ theme: args.useTheme });
		if (args.tuiMode) settings.applyOverrides({ tuiMode: args.tuiMode });
		if (args.verbose) settings.applyOverrides({ quietStartup: false });
		if (args.models) settings.applyOverrides({ enabledModels: args.models });
		const { shell, hookShell } = await configuredSessionShell(options, cwd, {
			shellPath: settings.getShellPath(),
			shellCommandPrefix: settings.getShellCommandPrefix(),
		});
		models = await createModels(options, cwd, signal, hookShell);
		const { loaded, packages, parsed } = await loadExtensionsFor(options, cwd, settings, models, preloaded);
		loadedRuntime = loaded.runtime;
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
		const [hookConfig, claudeConfig] = await Promise.all([
			loadHooks({ agentDir, cwd, projectTrusted, cleanSettings: blankComments }),
			loadConfiguredClaudeHooks({ agentDir, cwd, projectTrusted, settings, env: options.env }),
			packagePaths.skillPaths.length || packagePaths.promptPaths.length
				? resources.reload({ extensionPaths: packagePaths })
				: undefined,
		]);
		signal.throwIfAborted();
		const { tools, modifiers } = toolSelection(parsed);
		const dependencies: SessionDependencies = {
			...(modifiers
				? { usesDefaultTools: true, defaultToolModifiers: tools, excludeRestoredTool: toolExclusions(parsed) }
				: {}),
			settings,
			models,
			resources,
			shell,
			hookShell,
			hooks: hookConfig.hooks,
			claudeHooks: claudeConfig.config,
			agentDir,
			projectTrusted,
			extensions,
		};
		return {
			dependencies,
			parsed,
			hookDiagnostics: [...hookConfig.diagnostics, ...claudeConfig.diagnostics],
			themePaths: [
				...(absolutePaths(args.themes, options.cwd) ?? []),
				...(args.noThemes ? [] : packages.filter(({ kind }) => kind === "themes").map(({ path }) => path)),
			],
		};
	} catch (error) {
		preloaded?.loader.invalidate();
		if (extensions) extensions.invalidate();
		else loadedRuntime?.invalidate();
		await models?.close();
		signal.throwIfAborted();
		throw error;
	} finally {
		signal.removeEventListener("abort", abortLoad);
	}
}

export async function selectedTools(
	args: Args,
	dependencies: SessionDependencies,
	mode: AppMode,
): Promise<string[] | undefined> {
	if (!args.tools && !args.excludeTools && !args.noTools && !args.noBuiltinTools) return;
	const { getBuiltInToolNames, getDefaultToolNames, TASK_TOOL_NAMES } = await import("../tools/index.ts");
	const taskTools = mode === "interactive" || mode === "rpc" ? TASK_TOOL_NAMES : [];
	const builtIns = [...getBuiltInToolNames(dependencies.shell), ...taskTools];
	const extensions = dependencies.extensions?.getAllRegisteredTools() ?? [];
	const extensionDefaults = extensions
		.filter(
			({ definition }) =>
				definition.defaultActive !== false && [undefined, "direct", "model-only"].includes(definition.exposure),
		)
		.map(({ definition }) => definition.name);
	const builtInDefaults = [...getDefaultToolNames(dependencies.shell), "context_fold", ...taskTools];
	const defaults = [
		...(args.noTools || args.noBuiltinTools
			? []
			: (dependencies.settings.getDefaultTools(builtInDefaults) ?? builtInDefaults)),
		...(args.noTools ? [] : extensionDefaults),
	];
	const available = [...new Set([...builtIns, "context_fold", ...extensions.map(({ definition }) => definition.name)])];
	const { tools, modifiers, matches, isMcpTool } = toolSelection(args);
	const selected = new Set(!args.tools || modifiers ? defaults : []);
	for (const tool of tools) {
		const name = modifiers ? tool.slice(1) : tool;
		const matching = available.filter((candidate) => (modifiers ? candidate === name : matches(name, candidate)));
		if (!matching.length && (!isMcpTool(name) || (modifiers && name.includes("*"))))
			throw new Error(`--tools: no tool matches "${tool}".`);
		for (const candidate of matching) {
			if (tool.startsWith("-")) selected.delete(candidate);
			else selected.add(candidate);
		}
	}
	const excluded = toolExclusions(args);
	for (const name of selected) if (excluded(name)) selected.delete(name);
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
	const { agentDir, args, mode, report, loadTrustExtensions = true } = startup;
	let global: Promise<SettingsManager> | undefined;
	const globalSettings = () => (global ??= loadSettings(cwd, agentDir, null));
	let preloaded: PreloadedExtensions | undefined;
	const release = () => preloaded?.loader.invalidate();
	signal.addEventListener("abort", release, { once: true });
	try {
		const { hasTrustRequiringProjectResources } = await import("../resources/index.ts");
		const trust = await new TrustStore(agentDir).resolve(cwd, {
			hasResources: await hasTrustRequiringProjectResources(cwd, agentDir),
			trustOverride: args.trust,
			decideWithExtensions: async () => {
				if (!loadTrustExtensions) return;
				signal.throwIfAborted();
				if (
					args.noExtensions &&
					!args.extensions?.some((path) => !path.startsWith("builtin:")) &&
					!startup.extensionFactories?.some((entry) => typeof entry === "function" || !entry.builtin)
				)
					return;
				const {
					createExtensionLoadScope,
					createNoopUI,
					emitProjectTrustEvent,
					preloadProjectTrustExtensions,
					withinExtensionDeadline,
				} = await import("../extensions/index.ts");
				const scope = createExtensionLoadScope();
				const settings = await globalSettings();
				const packages = await resolvePackages(startup, cwd, settings);
				const { options, discover } = discoverExtensionsFor(startup, cwd, settings, scope, packages.resources);
				const discovery = await discover();
				const loader = await preloadProjectTrustExtensions(discovery.entries, options, signal);
				preloaded = { loader, scope, packages, discovery };
				signal.throwIfAborted();
				const { result, errors } = await withinExtensionDeadline(signal, () =>
					emitProjectTrustEvent(
						loader,
						{ type: "project_trust", cwd },
						{
							cwd,
							mode: mode === "interactive" ? "tui" : mode,
							hasUI: mode === "interactive" && ui !== undefined,
							ui: ui ?? createNoopUI(),
						},
					),
				);
				for (const { extensionPath, error } of errors) report(`Extension ${extensionPath} (project_trust): ${error}`);
				signal.throwIfAborted();
				return result;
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
		const settings = await globalSettings();
		settings.setProjectTrusted(trust.decision === true);
		await settings.flush();
		signal.throwIfAborted();
		return { ...trust, settings, preloaded };
	} catch (error) {
		release();
		signal.throwIfAborted();
		throw error;
	} finally {
		signal.removeEventListener("abort", release);
	}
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
