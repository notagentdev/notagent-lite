import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Terminal } from "@notagent-lite/tui";
import {
	type AppMode,
	getAgentDir,
	type ProjectTrustContext,
	type SettingsManagerContract,
	TrustStore,
	VERSION,
} from "../config/index.ts";
import type { CreateSessionRuntimeOptions, RuntimeEvent, SessionDependencies, SessionRuntime } from "../core/index.ts";
import type { InlineExtension } from "../extensions/index.ts";
import type { HookDeclaration, HookLoadDiagnostic } from "../hooks/index.ts";
import type { ModelRuntimeOptions } from "../models/index.ts";
import { createOutputChannel, jsonEventWriter, type OutputChannel, runJsonMode, runPrintMode } from "../modes/index.ts";
import {
	boundedAfterAbort,
	type ShellDiscovery,
	type SignalSource,
	WINDOWS_SHUTDOWN_GRACE_MS,
	watchSignals,
} from "../process/index.ts";
import type { SessionManager } from "../session/index.ts";
import { type Args, helpText, parseArgs } from "./args.ts";
import { prepareInitialMessage, readPipedStdin } from "./initial-message.ts";
import { isSubcommand, runSubcommand } from "./subcommands.ts";

export interface MainOptions {
	stdin?: Readable & { isTTY?: boolean };
	stdout?: Writable & { isTTY?: boolean; hasColors?(count: number, env: NodeJS.ProcessEnv): boolean };
	stderr?: Writable;
	interactiveTerminal?: Terminal;
	signals?: SignalSource;
	platform?: NodeJS.Platform;
	shellDiscovery?: ShellDiscovery;
	ipcOnly?: boolean;
	cwd?: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	extensionFactories?: readonly InlineExtension[];
	modelOptions?: ModelRuntimeOptions;
	/** How long a prompt on the command line waits for the first data on a piped stdin. */
	stdinWaitMs?: number;
}

const STDIN_WAIT_MS = 10_000;

type Streams = Required<Pick<MainOptions, "stdin" | "stdout" | "stderr" | "signals">>;

interface StartOptions {
	argv: readonly string[];
	args: Args;
	options: MainOptions;
	streams: Streams;
	mode: AppMode;
	report: (message: string) => void;
	controller: AbortController;
	output?: OutputChannel;
	stdinText: Promise<string>;
	setRuntime: (runtime: SessionRuntime) => void;
	onJsonError: (error: unknown) => void;
	onModeHandoff: () => void;
}

export function resolveMode(
	args: Pick<Args, "mode" | "print" | "initOnly">,
	stdinIsTTY?: boolean,
	stdoutIsTTY?: boolean,
): AppMode {
	if (args.initOnly) return "print";
	if (args.mode === "rpc" || args.mode === "json") return args.mode;
	return args.print || !stdinIsTTY || !stdoutIsTTY ? "print" : "interactive";
}

export function errorMessage(error: unknown): string {
	if (error instanceof AggregateError && error.errors.length)
		return `${error.message} (${error.errors.map(errorMessage).join(", ")})`;
	return error instanceof Error ? error.message : String(error);
}

function eventDiagnostics(event: RuntimeEvent, report: (message: string) => void) {
	if ("diagnostic" in event) {
		const { diagnostic } = event;
		const location = "source" in diagnostic ? diagnostic.source : "path" in diagnostic ? diagnostic.path : undefined;
		report(location ? `${location}: ${diagnostic.message}` : diagnostic.message);
		return;
	}
	switch (event.type) {
		case "hook_message":
			report(event.label ? `${event.label}: ${event.message}` : event.message);
			return;
		case "extension_error":
			report(`Extension ${event.error.extensionPath} (${event.error.event}): ${event.error.error}`);
			return;
		case "observer_error":
			report(errorMessage(event.error));
			return;
		case "session_recovered":
			report(
				`Recovered session journal at line ${event.recovery.line} (${event.recovery.bytesRemoved} bytes removed).`,
			);
	}
}

export async function main(argv: readonly string[], options: MainOptions = {}): Promise<number> {
	const streams: Streams = {
		stdin: options.stdin ?? process.stdin,
		stdout: options.stdout ?? process.stdout,
		stderr: options.stderr ?? process.stderr,
		signals: options.signals ?? process,
	};
	const report = (message: string) => {
		if (!streams.stderr.destroyed && !streams.stderr.writableEnded) streams.stderr.write(`notagent-lite: ${message}\n`);
	};
	const controller = new AbortController();
	const shutdownGrace = (options.platform ?? process.platform) === "win32" ? WINDOWS_SHUTDOWN_GRACE_MS : undefined;
	let runtime: SessionRuntime | undefined;
	let output: OutputChannel | undefined;
	let outputError: unknown;
	let reportedError = false;
	let exitCode = 0;
	let watching: ReturnType<typeof watchSignals> | undefined;
	try {
		if (isSubcommand(argv)) {
			output = createOutputChannel(streams.stdout, streams.stderr);
			watching = watchSignals(streams.signals, controller, () => undefined, options.platform, options.ipcOnly);
			const cwd = options.cwd ?? process.cwd();
			const env = options.env ?? process.env;
			exitCode = await boundedAfterAbort(
				runSubcommand(argv, {
					stdin: streams.stdin,
					stdinIsTTY: streams.stdin.isTTY,
					output,
					stderr: streams.stderr,
					cwd,
					env,
					agentDir: options.agentDir ?? getAgentDir({ cwd, env }),
					signal: controller.signal,
					report,
					modelOptions: options.modelOptions,
					extensionFactories: options.extensionFactories,
					platform: options.platform,
					shellDiscovery: options.shellDiscovery,
				}),
				controller.signal,
				shutdownGrace,
			);
		} else {
			const args = parseArgs(argv);
			if (args.diagnostics.length) throw new Error(args.diagnostics.join("\n"));
			if (args.version) {
				output = createOutputChannel(streams.stdout, streams.stderr);
				const flushed = output.write(`${VERSION}\n`);
				await Promise.all([flushed, output.close()]);
				return 0;
			}
			const mode = args.help ? "print" : resolveMode(args, streams.stdin.isTTY, streams.stdout.isTTY);
			const listing = args.listModels !== undefined;
			const abortRuntime = () => {
				void runtime?.abort().catch((error: unknown) => report(errorMessage(error)));
			};
			if (listing || mode !== "interactive") {
				output = createOutputChannel(streams.stdout, streams.stderr, {
					onError: (error) => {
						outputError ??= error;
						controller.abort(error);
						abortRuntime();
					},
				});
			}
			if (mode !== "interactive" || listing || (options.platform ?? process.platform) === "win32") {
				watching = watchSignals(streams.signals, controller, abortRuntime, options.platform, options.ipcOnly);
			}
			const stdinWaitMs = options.stdinWaitMs ?? STDIN_WAIT_MS;
			const silence =
				args.messages.length || args.fileArgs.length
					? {
							milliseconds: stdinWaitMs,
							report: () =>
								report(
									`No data on stdin after ${stdinWaitMs / 1000} s, continuing without it. Use "< /dev/null" to skip the wait.`,
								),
						}
					: undefined;
			const stdinText =
				!args.help && !args.initOnly && !listing && mode !== "rpc" && !streams.stdin.isTTY
					? readPipedStdin(streams.stdin, controller.signal, silence).catch((error: unknown) => {
							controller.abort(error);
							return "";
						})
					: Promise.resolve("");
			exitCode = await boundedAfterAbort(
				start({
					argv,
					args,
					options,
					streams,
					mode,
					report,
					controller,
					output,
					stdinText,
					setRuntime(active) {
						runtime = active;
						if (controller.signal.aborted) abortRuntime();
					},
					onModeHandoff() {
						controller.signal.throwIfAborted();
						watching?.close();
						watching = undefined;
					},
					onJsonError(error) {
						outputError ??= error;
						controller.abort(error);
						abortRuntime();
					},
				}),
				controller.signal,
				shutdownGrace,
			);
			if (outputError !== undefined) throw outputError;
		}
	} catch (error) {
		controller.abort(error);
		if (!watching?.exitCode) {
			report(errorMessage(outputError ?? error));
			reportedError = true;
		}
		exitCode = 1;
	} finally {
		try {
			await output?.close();
		} catch (error) {
			if (!reportedError) report(errorMessage(error));
			exitCode ||= 1;
		} finally {
			watching?.close();
		}
	}
	return watching?.exitCode ?? exitCode;
}

async function start({
	argv,
	args,
	options,
	streams,
	mode,
	report,
	controller,
	output,
	stdinText,
	setRuntime,
	onJsonError,
	onModeHandoff,
}: StartOptions): Promise<number> {
	const {
		configuredShell,
		createModels,
		buildServices,
		describeProjectTrust,
		getProjectTrust,
		loadExtensionsFor,
		loadSettings,
		reportSettings,
		selectedTools,
		terminalTrustUI,
	} = await import("./startup.ts");
	const { signal } = controller;
	signal.throwIfAborted();
	const cwd = resolve(options.cwd ?? process.cwd());
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir({ cwd, env });
	const startup = { ...options, argv, args, cwd, agentDir, env, mode, report };
	if (args.help || args.listModels !== undefined) {
		if (!output) throw new Error("Model listing requires an output channel.");
		const trust = await getProjectTrust(cwd, startup, signal);
		const { settings, preloaded } = trust;
		let models: Awaited<ReturnType<typeof createModels>> | undefined;
		try {
			reportSettings(settings, report);
			models = await createModels(startup, cwd, signal, configuredShell(startup, cwd, settings.getShellPath()));
			const extensions =
				args.noExtensions &&
				!args.extensions?.length &&
				!startup.extensionFactories?.some((entry) => typeof entry === "function" || !entry.builtin)
					? undefined
					: await loadExtensionsFor(startup, cwd, settings, models, preloaded);
			if (!extensions && !args.help) {
				const diagnostics = parseArgs(argv, new Map()).diagnostics;
				if (diagnostics.length) throw new Error(diagnostics.join("\n"));
			}
			try {
				if (args.help) await output.write(helpText(extensions?.flags));
				else if (args.listModels !== undefined) {
					const { listModels } = await import("./list-models.ts");
					await listModels(models, args.listModels, output, signal);
				}
			} finally {
				extensions?.loaded.runtime.invalidate();
			}
			return 0;
		} finally {
			preloaded?.loader.invalidate();
			await models?.close();
		}
	}

	const { openSession, validateSessionOptions } = await import("./session.ts");
	const { VIRTUAL_MODEL_API } = await import("../models/index.ts");
	validateSessionOptions(args);
	if (args.provider && !args.model) throw new Error("--provider requires --model.");
	const terminal = mode === "interactive" ? streams : undefined;
	const pickerTerminal =
		terminal ?? (mode !== "rpc" && streams.stdin.isTTY ? { stdin: streams.stdin, stdout: streams.stderr } : undefined);
	const trustStore = new TrustStore(agentDir);
	const startupWarnings = new Set<string>();
	const reportStartupWarning = terminal ? (message: string) => startupWarnings.add(message) : report;
	const startupUI = terminal ? terminalTrustUI(terminal, signal, reportStartupWarning) : undefined;
	let generationUI: ProjectTrustContext["ui"] | undefined;
	const resolveTrust = (
		path: string,
		trustSignal: AbortSignal,
		reportWarning: StartOptions["report"],
		ui?: ProjectTrustContext["ui"],
	) => {
		const question = `Trust project resources in ${path}?`;
		return getProjectTrust(
			path,
			{ ...startup, report: reportWarning },
			trustSignal,
			ui,
			ui &&
				(async () => {
					if (ui === startupUI) return ui.confirm(question, "", { signal: trustSignal });
					const choice = await ui.select(question, ["Trust", "Do not trust"], {
						signal: trustSignal,
						blockedKind: "permission",
					});
					return choice === undefined ? undefined : choice === "Trust";
				}),
		);
	};
	// A resume picker can select a different workspace. Defer its trust decision until that cwd is known.
	const resolveBeforeSelection = !args.session && !args.resume;
	let trust = resolveBeforeSelection ? await resolveTrust(cwd, signal, reportStartupWarning, startupUI) : undefined;
	let settings = trust?.settings ?? (await loadSettings(cwd, agentDir, args.trust ?? null));
	const session = await openSession(
		args,
		cwd,
		agentDir,
		env.NOTAGENT_LITE_SESSION_DIR ?? settings.getSessionDir(),
		pickerTerminal,
		signal,
	).catch((error: unknown) => {
		trust?.preloaded?.loader.invalidate();
		throw error;
	});
	if (!session) {
		trust?.preloaded?.loader.invalidate();
		return 0;
	}

	let dependencies: SessionDependencies | undefined;
	let runtime: SessionRuntime | undefined;
	let extensionRequestedShutdown = false;
	let rpcOwnsRuntime = false;
	let interactiveOwnsStartup = false;
	try {
		const sessionCwd = session.getCwd();
		if (sessionCwd !== cwd && !(await stat(sessionCwd)).isDirectory())
			throw new Error(`Session working directory is not a directory: ${sessionCwd}`);
		if (sessionCwd !== cwd || !trust) {
			trust?.preloaded?.loader.invalidate();
			trust = await resolveTrust(sessionCwd, signal, reportStartupWarning, startupUI);
			settings = trust.settings;
		}
		signal.throwIfAborted();
		const services = await buildServices({
			...startup,
			report: reportStartupWarning,
			session,
			trust,
			signal,
		});
		dependencies = services.dependencies;
		const parsed = services.parsed;
		if (mode === "rpc" && parsed.fileArgs.length) throw new Error("@file arguments are not supported in RPC mode.");

		const generationResources = new WeakMap<
			SettingsManagerContract,
			{
				hooks: readonly HookDeclaration[];
				diagnostics: readonly HookLoadDiagnostic[];
				warnings: ReadonlySet<string>;
				themePaths: readonly string[];
				trustStatus: string;
			}
		>();
		generationResources.set(settings, {
			hooks: dependencies.hooks ?? [],
			diagnostics: services.hookDiagnostics,
			warnings: startupWarnings,
			themePaths: services.themePaths,
			trustStatus: describeProjectTrust(trust),
		});
		if (mode !== "interactive")
			for (const diagnostic of services.hookDiagnostics)
				eventDiagnostics({ type: "hook_load_diagnostic", diagnostic }, report);
		const initial =
			mode === "rpc"
				? { messages: [] }
				: await prepareInitialMessage(parsed, cwd, await stdinText, settings.getImageAutoResize(), signal);
		signal.throwIfAborted();
		const { selectModel } = await import("./model.ts");
		const selection = await selectModel(
			parsed,
			dependencies.models,
			settings,
			session,
			mode,
			signal,
			reportStartupWarning,
		);
		if (mode !== "interactive" && !args.initOnly) {
			const model = selection.model;
			if (!model) throw new Error("No available model. Use --model or --list-models.");
			if (model.api !== VIRTUAL_MODEL_API && !(await dependencies.models.checkAuth(model.provider, { signal })))
				throw new Error(`No usable credentials for "${model.provider}".`);
		}
		const activeTools = await selectedTools(parsed, dependencies, mode);
		const startSource = args.fork ? "fork" : session.getEntryCount() ? "resume" : "new";
		if (parsed.name !== undefined) {
			const name = parsed.name.trim();
			if (!name) throw new Error("Session name cannot be empty.");
			if (session.getSessionName() !== name) await session.appendSessionInfo(name);
		}
		await recordSelection(session, selection);
		let emitJson: ReturnType<typeof jsonEventWriter> | undefined;
		if (mode === "json" && output) void output.write(`${JSON.stringify(session.getHeader())}\n`).catch(onJsonError);
		const { SessionRuntime } = await import("../core/index.ts");
		const runtimeOptions: CreateSessionRuntimeOptions = {
			...dependencies,
			...selection,
			experimental: parsed.experimental,
			session,
			agentDir,
			mode: mode === "interactive" ? "tui" : mode,
			activeTools,
			folding: settings.getContextFolding(),
			startSource,
			setup:
				args.initOnly || (args.init && mode !== "interactive")
					? "init"
					: args.maintenance && mode !== "interactive"
						? "maintenance"
						: undefined,
			onShutdown: () => {
				extensionRequestedShutdown = true;
				controller.abort();
				void runtime?.abort().catch((error: unknown) => report(errorMessage(error)));
			},
			reportStartup: (event) => {
				emitJson?.(event);
				if (mode === "print" || mode === "json") eventDiagnostics(event, report);
			},
			buildGeneration: async (next: SessionManager, reason, generationSignal) => {
				const nextCwd = next.getCwd();
				const warnings = new Set<string>();
				const reportWarning = terminal ? (message: string) => warnings.add(message) : report;
				const nextTrust = await resolveTrust(nextCwd, generationSignal, reportWarning, generationUI);
				const generation = await buildServices({
					...startup,
					report: reportWarning,
					session: next,
					trust: nextTrust,
					signal: generationSignal,
				});
				try {
					if (parsed.apiKey && selection.model)
						await generation.dependencies.models.setRuntimeApiKey(selection.model.provider, parsed.apiKey, {
							signal: generationSignal,
						});
					await selectedTools(parsed, generation.dependencies, mode);
					generationResources.set(nextTrust.settings, {
						hooks: generation.dependencies.hooks ?? [],
						diagnostics: generation.hookDiagnostics,
						warnings,
						themePaths: generation.themePaths,
						trustStatus: describeProjectTrust(nextTrust),
					});
					if (mode !== "interactive")
						for (const diagnostic of generation.hookDiagnostics)
							eventDiagnostics({ type: "hook_load_diagnostic", diagnostic }, report);
					if (reason === "reload" && parsed.verbose && mode !== "interactive") report("Reloaded session resources.");
					return generation.dependencies;
				} catch (error) {
					generation.dependencies.extensions?.invalidate();
					await generation.dependencies.models.close();
					throw error;
				}
			},
		};
		signal.throwIfAborted();
		if (mode === "rpc") {
			const { runRpcMode } = await import("../modes/index.ts");
			runtime = new SessionRuntime(runtimeOptions, runtimeOptions.reportStartup);
			setRuntime(runtime);
			if (activeTools) runtime.setActiveTools(activeTools);
			rpcOwnsRuntime = true;
			return await runRpcMode(runtime, {
				...streams,
				output,
				onSignalHandoff: onModeHandoff,
				platform: options.platform,
				ipcOnly: options.ipcOnly,
				reportError: (error) => report(errorMessage(error)),
			});
		}
		if (mode === "interactive") {
			const { runInteractiveMode } = await import("../modes/index.ts");
			runtime = new SessionRuntime(runtimeOptions, runtimeOptions.reportStartup);
			setRuntime(runtime);
			const interactiveRuntime = runtime;
			const themes = parsed.noThemes
				? await import("./themes.ts").then(({ loadExplicitThemes }) =>
						loadExplicitThemes(services.themePaths, settings, signal, reportStartupWarning),
					)
				: undefined;
			interactiveOwnsStartup = true;
			const exitCode = await runInteractiveMode(runtime, {
				signals: streams.signals,
				...(options.interactiveTerminal && { terminal: options.interactiveTerminal }),
				platform: options.platform,
				onSignalHandoff: onModeHandoff,
				...initial,
				themes: themes ? () => themes : undefined,
				hooks: () =>
					interactiveRuntime.hooksDisabled
						? []
						: (generationResources.get(interactiveRuntime.settingsManager)?.hooks ?? []),
				hookDiagnostics: () => generationResources.get(interactiveRuntime.settingsManager)?.diagnostics ?? [],
				startupWarnings: () => generationResources.get(interactiveRuntime.settingsManager)?.warnings ?? [],
				workspaceInFooter: true,
				reportError: (error) => report(errorMessage(error)),
				projectTrust: {
					status: () => generationResources.get(interactiveRuntime.settingsManager)?.trustStatus ?? "Undecided",
					skippedAtStartup: trust.hasResources && trust.decision !== true,
					bindUI: (ui) => {
						generationUI = ui;
					},
					async options(cwd) {
						return (await trustStore.getOptions(cwd)).map(({ label, savedPath, updates }) => ({
							label,
							async save() {
								await trustStore.update(updates);
								return savedPath;
							},
						}));
					},
				},
				initializeRuntime: true,
				env,
				themePaths: () => generationResources.get(interactiveRuntime.settingsManager)?.themePaths ?? [],
				agentDir,
				signal,
			});
			const { formatExitSummary } = await import("./exit-summary.ts");
			const { stdout } = streams;
			const summary = formatExitSummary(runtime.getSessionStats(), {
				cwd,
				agentDir,
				platform: options.platform,
				color: !!stdout.isTTY && !env.NO_COLOR && (stdout.hasColors?.(16, env) ?? (!!env.TERM && env.TERM !== "dumb")),
			});
			if (summary) {
				await new Promise<void>((resolve, reject) => {
					stdout.write(`${summary}\n`, (error) => (error ? reject(error) : resolve()));
				});
			}
			return exitCode;
		}
		runtime = new SessionRuntime(runtimeOptions, runtimeOptions.reportStartup);
		setRuntime(runtime);
		if (mode === "json" && output) emitJson = jsonEventWriter(output, onJsonError, runtime);
		if (activeTools) runtime.setActiveTools(activeTools);
		await runtime.initialize();
		signal.throwIfAborted();
		if (args.initOnly) {
			await runtime.sessionReady(signal);
			return 0;
		}
		if (!output) throw new Error("Headless mode requires an output channel.");
		const oneShot = { ...initial, output, signal, reportError: report };
		return mode === "json"
			? await runJsonMode(runtime, { ...oneShot, observingStartup: true })
			: await runPrintMode(runtime, oneShot);
	} catch (error) {
		if (extensionRequestedShutdown && error === signal.reason) return 0;
		throw error;
	} finally {
		if (!interactiveOwnsStartup) for (const warning of startupWarnings) report(warning);
		try {
			if (runtime) {
				if (!rpcOwnsRuntime) await runtime.dispose();
			} else {
				trust?.preloaded?.loader.invalidate();
				dependencies?.extensions?.invalidate();
				await Promise.all([session.close(), dependencies?.models.close()]);
			}
		} finally {
			await settings.flush();
			reportSettings(settings, report);
		}
	}
}

async function recordSelection(
	session: SessionManager,
	{ model, thinkingLevel }: Pick<CreateSessionRuntimeOptions, "model" | "thinkingLevel">,
) {
	if (!model) return;
	const branch = session.getBranch();
	const previousModel = branch.findLast((entry) => entry.type === "model_change");
	const previousLevel = branch.findLast((entry) => entry.type === "thinking_level_change");
	// Metadata alone stays in memory until the first conversation entry. Recording
	// the startup selection lets later invocations restore it, including CLI overrides.
	if (previousModel?.provider !== model.provider || previousModel.modelId !== model.id)
		await session.appendModelChange(model.provider, model.id);
	if (thinkingLevel !== undefined && previousLevel?.thinkingLevel !== thinkingLevel)
		await session.appendThinkingLevelChange(thinkingLevel);
}
