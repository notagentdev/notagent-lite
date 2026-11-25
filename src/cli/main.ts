import { stat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import {
	type AppMode,
	getAgentDir,
	type ProjectTrustDecision,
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
	stdout?: Writable & { isTTY?: boolean };
	stderr?: Writable;
	signals?: SignalSource;
	platform?: NodeJS.Platform;
	shellDiscovery?: ShellDiscovery;
	ipcOnly?: boolean;
	cwd?: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	extensionFactories?: readonly InlineExtension[];
	modelOptions?: ModelRuntimeOptions;
}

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

export function resolveMode(args: Pick<Args, "mode" | "print">, stdinIsTTY?: boolean, stdoutIsTTY?: boolean): AppMode {
	if (args.mode === "rpc" || args.mode === "json") return args.mode;
	return args.print || !stdinIsTTY || !stdoutIsTTY ? "print" : "interactive";
}

export function errorMessage(error: unknown): string {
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
		if (!streams.stderr.destroyed && !streams.stderr.writableEnded) streams.stderr.write(`bpi: ${message}\n`);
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
			const stdinText =
				!args.help && !listing && mode !== "rpc" && !streams.stdin.isTTY
					? readPipedStdin(streams.stdin, controller.signal).catch((error: unknown) => {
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
		getProjectTrust,
		loadExtensionsFor,
		loadSettings,
		selectedTools,
	} = await import("./startup.ts");
	const { signal } = controller;
	signal.throwIfAborted();
	const cwd = options.cwd ?? process.cwd();
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir({ cwd, env });
	const startup = { ...options, argv, args, cwd, agentDir, env, mode, report };
	if (args.help || args.listModels !== undefined) {
		if (!output) throw new Error("Model listing requires an output channel.");
		const settings = await loadSettings(cwd, agentDir, await getProjectTrust(cwd, startup));
		for (const { path, scope, error } of settings.drainErrors()) report(`${path ?? scope}: ${error.message}`);
		const models = await createModels(startup, cwd, signal, configuredShell(startup, cwd, settings.getShellPath()));
		try {
			const extensions =
				args.noExtensions &&
				!args.extensions?.length &&
				!startup.extensionFactories?.some((entry) => typeof entry === "function" || !entry.builtin)
					? undefined
					: await loadExtensionsFor(startup, cwd, settings, models);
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
			await models.close();
		}
	}

	const { openSession, ask, validateSessionOptions } = await import("./session.ts");
	const { VIRTUAL_MODEL_API } = await import("../models/index.ts");
	validateSessionOptions(args);
	if (args.provider && !args.model) throw new Error("--provider requires --model.");
	const terminal = mode === "interactive" ? streams : undefined;
	const pickerTerminal =
		terminal ?? (mode !== "rpc" && streams.stdin.isTTY ? { stdin: streams.stdin, stdout: streams.stderr } : undefined);
	const resolveTrust = async (path: string, askIfUndecided: boolean): Promise<ProjectTrustDecision> => {
		const decision = await getProjectTrust(path, startup);
		if (decision !== null || !terminal || !askIfUndecided) return decision;
		const answer = (await ask(terminal, `Trust project resources in ${path}? [y/N] `, signal)).trim();
		const trusted = /^(y|yes)$/i.test(answer);
		await new TrustStore(agentDir).setProjectTrust(path, trusted);
		return trusted;
	};
	let trust = await resolveTrust(cwd, !args.session && !args.resume);
	let settings = await loadSettings(cwd, agentDir, trust);
	const session = await openSession(
		args,
		cwd,
		agentDir,
		env.BPI_SESSION_DIR ?? settings.getSessionDir(),
		pickerTerminal,
		signal,
	);
	if (!session) return 0;

	let dependencies: SessionDependencies | undefined;
	let runtime: SessionRuntime | undefined;
	let extensionRequestedShutdown = false;
	let rpcOwnsRuntime = false;
	try {
		const sessionCwd = session.getCwd();
		if (sessionCwd !== cwd && !(await stat(sessionCwd)).isDirectory())
			throw new Error(`Session working directory is not a directory: ${sessionCwd}`);
		if (sessionCwd !== cwd || (terminal && trust === null)) {
			trust = await resolveTrust(sessionCwd, true);
			settings = await loadSettings(sessionCwd, agentDir, trust);
		}
		signal.throwIfAborted();
		const services = await buildServices({ ...startup, session, settings, signal });
		dependencies = services.dependencies;
		const parsed = services.parsed;
		if (mode === "rpc" && parsed.fileArgs.length) throw new Error("@file arguments are not supported in RPC mode.");

		const generationResources = new WeakMap<
			SettingsManagerContract,
			{
				hooks: readonly HookDeclaration[];
				diagnostics: readonly HookLoadDiagnostic[];
				themePaths: readonly string[];
			}
		>();
		generationResources.set(settings, {
			hooks: dependencies.hooks ?? [],
			diagnostics: services.hookDiagnostics,
			themePaths: services.themePaths,
		});
		const localTrust = new Map<string, ProjectTrustDecision>([[sessionCwd, trust]]);
		if (mode !== "interactive")
			for (const diagnostic of services.hookDiagnostics)
				eventDiagnostics({ type: "hook_load_diagnostic", diagnostic }, report);
		const initial =
			mode === "rpc" ? { messages: [] } : await prepareInitialMessage(parsed, cwd, await stdinText, signal);
		signal.throwIfAborted();
		const { selectModel } = await import("./model.ts");
		const selection = await selectModel(parsed, dependencies.models, settings, session, mode, signal, report);
		if (mode !== "interactive") {
			const model = selection.model;
			if (!model) throw new Error("No available model. Use --model or --list-models.");
			if (model.api !== VIRTUAL_MODEL_API && !(await dependencies.models.checkAuth(model.provider, { signal })))
				throw new Error(`No usable credentials for "${model.provider}".`);
		}
		const activeTools = await selectedTools(parsed, dependencies);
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
			session,
			agentDir,
			mode: mode === "interactive" ? "tui" : mode,
			activeTools,
			folding: settings.getContextFolding(),
			startSource,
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
				const nextTrust = localTrust.get(nextCwd) ?? (await getProjectTrust(nextCwd, startup));
				const nextSettings = await loadSettings(nextCwd, agentDir, nextTrust);
				const generation = await buildServices({
					...startup,
					session: next,
					settings: nextSettings,
					signal: generationSignal,
				});
				try {
					if (parsed.apiKey && selection.model)
						await generation.dependencies.models.setRuntimeApiKey(selection.model.provider, parsed.apiKey, {
							signal: generationSignal,
						});
					await selectedTools(parsed, generation.dependencies);
					generationResources.set(nextSettings, {
						hooks: generation.dependencies.hooks ?? [],
						diagnostics: generation.hookDiagnostics,
						themePaths: generation.themePaths,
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
						loadExplicitThemes(services.themePaths, settings, signal, report),
					)
				: undefined;
			return await runInteractiveMode(runtime, {
				signals: streams.signals,
				platform: options.platform,
				onSignalHandoff: onModeHandoff,
				...initial,
				themes: themes ? () => themes : undefined,
				hooks: () => generationResources.get(interactiveRuntime.settingsManager)?.hooks ?? [],
				hookDiagnostics: () => generationResources.get(interactiveRuntime.settingsManager)?.diagnostics ?? [],
				workspaceInFooter: true,
				reportError: (error) => report(errorMessage(error)),
				trust: {
					decision: trust === true ? "trusted" : trust === false ? "untrusted" : "undecided",
					async apply(choice, trustSignal) {
						trustSignal.throwIfAborted();
						const activeCwd = interactiveRuntime.sessionManager.getCwd();
						const previous = localTrust.get(activeCwd);
						localTrust.set(activeCwd, choice !== "deny");
						try {
							await interactiveRuntime.reload();
						} catch (error) {
							if (previous === undefined) localTrust.delete(activeCwd);
							else localTrust.set(activeCwd, previous);
							throw error;
						}
						trustSignal.throwIfAborted();
						if (choice === "remember") await new TrustStore(agentDir).setProjectTrust(activeCwd, true);
					},
				},
				initializeRuntime: true,
				themePaths: () => generationResources.get(interactiveRuntime.settingsManager)?.themePaths ?? [],
				agentDir,
				signal,
			});
		}
		runtime = new SessionRuntime(runtimeOptions, runtimeOptions.reportStartup);
		setRuntime(runtime);
		if (mode === "json" && output) emitJson = jsonEventWriter(output, onJsonError, runtime);
		if (activeTools) runtime.setActiveTools(activeTools);
		await runtime.initialize();
		signal.throwIfAborted();
		if (!output) throw new Error("Headless mode requires an output channel.");
		const oneShot = { ...initial, output, signal, reportError: report };
		return mode === "json"
			? await runJsonMode(runtime, { ...oneShot, observingStartup: true })
			: await runPrintMode(runtime, oneShot);
	} catch (error) {
		if (extensionRequestedShutdown && error === signal.reason) return 0;
		throw error;
	} finally {
		try {
			if (runtime) {
				if (!rpcOwnsRuntime) await runtime.dispose();
			} else {
				dependencies?.extensions?.invalidate();
				await Promise.all([session.close(), dependencies?.models.close()]);
			}
		} finally {
			await settings.flush();
			for (const { path, scope, error } of settings.drainErrors()) report(`${path ?? scope}: ${error.message}`);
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
