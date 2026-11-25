import { createInterface } from "node:readline/promises";
import { type Readable, Writable } from "node:stream";
import type { OutputWriter } from "../modes/index.ts";
import { openBrowser } from "../process/index.ts";
import { parseArgs } from "./args.ts";
import type { MainOptions } from "./main.ts";

const packageCommands = new Set(["install", "list", "remove", "uninstall", "update", "config"]);
const authCommands = new Set(["login", "logout", "check", "print-api-key", "print-bearer-token"]);
const packageUsage = "Usage: notagent-lite install|remove <source> [-l] | list | update [source|--extensions|--models]";
const authUsage =
	"Usage: notagent-lite auth login|logout <provider> | check|print-api-key --provider <provider> [--model <model>]";

export function isSubcommand(argv: readonly string[]): boolean {
	const command = argv[0];
	return command !== undefined && (command === "auth" || command === "mcp" || packageCommands.has(command));
}

interface SubcommandOptions
	extends Pick<MainOptions, "modelOptions" | "platform" | "shellDiscovery" | "extensionFactories"> {
	stdin: Readable;
	output: OutputWriter;
	stderr: Writable;
	cwd: string;
	agentDir: string;
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	report: (message: string) => void;
	stdinIsTTY?: boolean;
}

export async function runSubcommand(argv: readonly string[], options: SubcommandOptions): Promise<number> {
	const [command, ...rest] = argv;
	const write = (line: string) => options.output.write(`${line}\n`);
	if (command === "mcp") return runMcp(rest, options, write);
	if (command === "auth") return runAuth(rest, options, write);
	if (rest.includes("--help") || rest.includes("-h")) {
		await write(packageUsage);
		return 0;
	}
	if (command === "config") throw new Error("Package resource configuration is available through settings.json.");
	const local = rest.includes("--local") || rest.includes("-l");
	const extensions = rest.includes("--extensions");
	const models = rest.includes("--models");
	const args = parseArgs(
		rest.filter((arg) => !["--local", "-l", "--extensions", "--models"].includes(arg)),
		new Map(),
	);
	const source = args.messages[0];
	if (args.diagnostics.length || args.fileArgs.length || args.messages.length > 1) throw new Error(packageUsage);
	const { agentDir, cwd, env, signal, report } = options;
	if ((extensions || models) && (command !== "update" || !!source || (extensions && models)))
		throw new Error(packageUsage);
	if (local && !["install", "remove", "uninstall"].includes(command ?? "")) throw new Error(packageUsage);
	const { PackageManager } = await import("../packages/index.ts");
	const { configuredShell, createModels, getProjectTrust } = await import("./startup.ts");
	const startup = {
		args,
		cwd,
		agentDir,
		env,
		argv: rest,
		extensionFactories: options.extensionFactories,
		mode: "print" as const,
		report,
		modelOptions: options.modelOptions,
		platform: options.platform,
		shellDiscovery: options.shellDiscovery,
	};
	const { settings, preloaded } = await getProjectTrust(cwd, startup, signal);
	preloaded?.loader.invalidate();
	const manager = new PackageManager({
		cwd,
		agentDir,
		settingsManager: settings,
		offline: args.offline || env.NOTAGENT_LITE_OFFLINE === "1",
	});
	if (command === "list") {
		if (source) throw new Error(packageUsage);
		const result = await manager.list();
		for (const diagnostic of result.diagnostics) report(diagnostic.message);
		for (const entry of result.packages)
			await write(`${entry.scope}\t${entry.source}${entry.installedPath ? `\t${entry.installedPath}` : ""}`);
		return Number(result.diagnostics.length > 0);
	}
	if (command === "update") {
		if (models) {
			if (args.offline || env.NOTAGENT_LITE_OFFLINE === "1")
				throw new Error("Model catalog updates require network access.");
			const runtime = await createModels(
				{
					...startup,
					modelOptions: { ...options.modelOptions, allowModelNetwork: true, refreshOnCreate: true },
				},
				cwd,
				signal,
				configuredShell(startup, cwd, settings.getShellPath()),
			);
			try {
				if (runtime.getError()) return 1;
				await write("Model catalogs refreshed.");
				return 0;
			} finally {
				await runtime.close();
			}
		}
		if (!source && !extensions)
			throw new Error("Self-update is unavailable. Use update --extensions or update <source>.");
		const result = await manager.update(source);
		for (const diagnostic of result.diagnostics) report(diagnostic.message);
		for (const entry of result.results) await write(`${entry.status}\t${entry.source}`);
		return Number(
			result.diagnostics.length > 0 || result.results.some(({ status }) => status === "error" || status === "offline"),
		);
	}
	if (!source) throw new Error(packageUsage);
	const result =
		command === "install" ? await manager.install(source, { local }) : await manager.remove(source, { local });
	if (result.message) report(result.message);
	await write(`${result.status}\t${result.source}`);
	return Number(result.status === "error" || result.status === "offline");
}

async function runMcp(
	args: string[],
	options: SubcommandOptions,
	write: (line: string) => Promise<void>,
): Promise<number> {
	const { cwd, agentDir, signal, report, output } = options;
	const { loadMcpCommand } = await import("../mcp/index.ts");
	const { runMcpCommand } = await loadMcpCommand();
	const command = args[0];
	const needsModels = command === "list" || command === "login";
	let models: Awaited<ReturnType<typeof import("./startup.ts")["createModels"]>> | undefined;
	try {
		if (needsModels && !args.includes("--help") && !args.includes("-h")) {
			const { configuredShell, createModels, getProjectTrust } = await import("./startup.ts");
			const startup = {
				...options,
				args: parseArgs([]),
				argv: [],
				mode: "print" as const,
				loadTrustExtensions: false,
				modelOptions: { ...options.modelOptions, allowModelNetwork: false, refreshOnCreate: false },
			};
			const { settings } = await getProjectTrust(cwd, startup, signal);
			models = await createModels(startup, cwd, signal, configuredShell(startup, cwd, settings.getShellPath()));
		}
		const code = await runMcpCommand(args, {
			cwd,
			agentDir,
			signal,
			log: (line) => {
				// The channel reports the first write failure when drained below.
				void write(line).catch(() => undefined);
			},
			error: report,
			credentialEnvironment: models?.credentialEnvironment(),
			providerToken: async (provider) => (await models?.getAuth(provider, { signal }))?.auth.apiKey,
		});
		await output.drain();
		return code;
	} finally {
		await models?.close();
	}
}

async function runAuth(
	[action, ...flags]: readonly string[],
	options: SubcommandOptions,
	write: (line: string) => Promise<void>,
): Promise<number> {
	if (flags.includes("--help") || flags.includes("-h") || action === "--help" || action === "-h") {
		await write(authUsage);
		return 0;
	}
	if (!action || !authCommands.has(action)) throw new Error(authUsage);
	if (action === "print-bearer-token") throw new Error("The CLI does not expose stored OAuth bearer tokens.");
	const apiKeyLogin = action === "login" && flags.includes("--api-key");
	const json = flags.includes("--json");
	const includeCredential = flags.includes("--credentials");
	const noRefresh = flags.includes("--no-refresh");
	if ((json || includeCredential || noRefresh) && action !== "check") throw new Error(authUsage);
	if (includeCredential && noRefresh)
		throw new Error("--credentials requires credential resolution and cannot be combined with --no-refresh.");
	const argv = flags.filter(
		(flag) =>
			!["--json", "--credentials", "--no-refresh", "--no-browser"].includes(flag) &&
			!(apiKeyLogin && flag === "--api-key"),
	);
	const args = parseArgs(argv, new Map());
	const interactiveAction = action === "login" || action === "logout";
	const providerArg = interactiveAction ? args.messages[0] : args.provider;
	if (
		args.diagnostics.length ||
		args.fileArgs.length ||
		args.messages.length !== Number(interactiveAction) ||
		(!providerArg && !args.model) ||
		(interactiveAction && (!providerArg || args.model || args.provider))
	)
		throw new Error(authUsage);
	const { configuredShell, createModels, getProjectTrust, loadExtensionsFor } = await import("./startup.ts");
	const { resolveCliModel } = await import("../models/index.ts");
	const { cwd, agentDir, env, signal, report, modelOptions, platform, shellDiscovery } = options;
	const startup = {
		args: { ...args, provider: providerArg },
		argv,
		extensionFactories: options.extensionFactories,
		cwd,
		agentDir,
		env,
		mode: "print" as const,
		report,
		modelOptions,
		platform,
		shellDiscovery,
	};
	const { settings, preloaded } = await getProjectTrust(cwd, startup, signal);
	let models: Awaited<ReturnType<typeof createModels>> | undefined;
	try {
		const runtime = await createModels(startup, cwd, signal, configuredShell(startup, cwd, settings.getShellPath()));
		models = runtime;
		const { loaded } = await loadExtensionsFor(startup, cwd, settings, runtime, preloaded);
		try {
			const selection = args.model
				? await resolveCliModel({ cliProvider: providerArg, cliModel: args.model, modelRuntime: runtime })
				: undefined;
			if (selection?.error) throw new Error(selection.error);
			const model = selection?.model;
			const provider =
				model?.provider ?? runtime.getProviderIds().find((id) => id.toLowerCase() === providerArg?.toLowerCase());
			if (!provider) throw new Error("Unknown provider. Supply a valid provider or model.");
			if (action === "logout") {
				await runtime.logout(provider, { signal });
				return 0;
			}
			if (action === "login") {
				return await loginProvider(provider, runtime, apiKeyLogin, flags.includes("--no-browser"), options);
			}
			const resolveAuth = () => (model ? runtime.getAuth(model, { signal }) : runtime.getAuth(provider, { signal }));
			if (action === "print-api-key") {
				const key = (await resolveAuth())?.auth.apiKey;
				if (!key) throw new Error(`No API key is available for "${provider}".`);
				await write(key);
				return 0;
			}
			try {
				const resolved = noRefresh ? undefined : await resolveAuth();
				const ready = noRefresh ? await runtime.checkAuth(provider, { signal }) : resolved !== undefined;
				const status = ready ? "ready" : "not_ready";
				await write(
					json
						? JSON.stringify({ status, provider, ...(includeCredential && { credential: resolved?.auth }) })
						: status,
				);
				return ready ? 0 : 1;
			} catch (error) {
				signal.throwIfAborted();
				report(error instanceof Error ? error.message : String(error));
				await write(json ? JSON.stringify({ status: "invalid", provider }) : "invalid");
				return 2;
			}
		} finally {
			loaded.runtime.invalidate();
		}
	} finally {
		preloaded?.loader.invalidate();
		await models?.close();
	}
}

async function readLoginInput(
	stdin: Readable,
	output: Writable,
	message: string,
	signal: AbortSignal,
	interrupt: () => void,
): Promise<string> {
	signal.throwIfAborted();
	const reader = createInterface({ input: stdin, output, terminal: true });
	const closed = Promise.withResolvers<never>();
	reader
		.once("SIGINT", interrupt)
		.once("close", () => closed.reject(new Error("Login input closed.")))
		.once("error", closed.reject);
	try {
		return await Promise.race([reader.question(message, { signal }), closed.promise]);
	} finally {
		reader.close();
	}
}

async function loginProvider(
	provider: string,
	runtime: import("../models/index.ts").ModelRuntime,
	apiKey: boolean,
	noBrowser: boolean,
	options: SubcommandOptions,
): Promise<number> {
	const { stdin, stdinIsTTY, stderr, report, platform, env } = options;
	const interrupt = new AbortController();
	const signal = AbortSignal.any([options.signal, interrupt.signal]);
	let active = true;
	const launch = async (url: string) => {
		if (noBrowser || signal.aborted) return;
		const started = await openBrowser(url, { platform, env }).catch(() => false);
		if (!started && active && !signal.aborted) report("Could not start a browser. Please open the URL yourself.");
	};
	const auth = runtime.getProvider(provider)?.auth;
	try {
		await runtime.login(provider, apiKey || !auth?.oauth ? "api_key" : "oauth", {
			signal,
			async prompt(prompt) {
				if (!stdinIsTTY) throw new Error("Auth login input requires an interactive terminal.");
				const promptSignal = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
				const cancel = () => interrupt.abort(new Error("Received SIGINT."));
				if (prompt.type === "secret") {
					stderr.write(`${prompt.message} `);
					const muted = new Writable({ write: (...[, , done]) => done() });
					try {
						return await readLoginInput(stdin, muted, " ", promptSignal, cancel);
					} finally {
						stderr.write("\n");
						muted.end();
					}
				}
				const choices =
					prompt.type === "select" ? ` (${prompt.options.map(({ id, label }) => `${id}: ${label}`).join(", ")})` : "";
				return readLoginInput(stdin, stderr, `${prompt.message}${choices} `, promptSignal, cancel);
			},
			notify(event) {
				if (signal.aborted) return;
				if (event.type === "auth_url") {
					report(event.instructions ? `${event.instructions}\n${event.url}` : event.url);
					void launch(event.url);
				} else if (event.type === "device_code") {
					report(`Open ${event.verificationUri} and enter ${event.userCode}.`);
					void launch(event.verificationUri);
				} else report(event.message);
			},
		});
		return 0;
	} catch (error) {
		if (interrupt.signal.aborted) return 130;
		throw error;
	} finally {
		active = false;
	}
}
