import { stat } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME, getAgentPaths, getProjectPaths, TrustStore } from "../config/index.ts";
import { openBrowser } from "../process/index.ts";
import {
	addMcpServerConfig,
	type LoadedMcpConfig,
	loadMcpConfig,
	type McpServerEntry,
	removeMcpServerConfig,
} from "./config.ts";
import { getMcpToolExposure } from "./exposure.ts";
import { untilAborted } from "./network.ts";
import { usesOAuth } from "./oauth.ts";
import {
	createMcpLog,
	errorMessage,
	McpOAuthCredentialStore,
	McpServerConnection,
	type McpTransportFactory,
} from "./runtime.ts";
import { validateMcpServerConfig } from "./validation.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} mcp add <server> [options] -- <command> [args...]
  ${APP_NAME} mcp add <server> [options] --url <url>
  ${APP_NAME} mcp remove <server> [-l]
  ${APP_NAME} mcp list [--json]
  ${APP_NAME} mcp login <server> [-l] [--timeout <seconds>]
  ${APP_NAME} mcp logout <server> [-l]

Configure and check MCP servers and sign in to OAuth servers without starting a session.
Reads ~/${CONFIG_DIR_NAME}/agent/mcp.json and, in trusted projects, ${CONFIG_DIR_NAME}/mcp.json.

Commands:
  add <server>            Add or replace a server in mcp.json
  remove <server>         Remove a server from mcp.json
  list                    Show state, tools, and errors (exits 1 on failure)
  login <server>          Sign in through the browser
  logout <server>         Delete the stored OAuth credentials

Options for add, remove, login, and logout:
  -l, --local             Use ${CONFIG_DIR_NAME}/mcp.json in the current project instead of the global file

Options for add:
  --url <url>             Streamable HTTP server URL (instead of a command)
  --env <KEY=VALUE>       Environment variable for a stdio server (repeatable)
  --cwd <dir>             Working directory for a stdio server
  --header <KEY=VALUE>    HTTP header (repeatable)
  --bearer-token-env-var <NAME>
                          Send "Authorization: Bearer \${NAME}"
  --oauth-client-id <id>  Pre-registered OAuth client id
  --oauth-client-secret <secret>
                          OAuth client secret (may be \${NAME} or !command)
  --oauth-callback-port <port>
                          Fixed OAuth callback port
  --oauth-client-name <name>
                          Client name sent when registering with the OAuth server
  --oauth-client-registration <mode>
                          auto (default), cimd, or dcr
  --exposure <mode>       codemode (default), deferred, direct, or hidden
  --description <text>    What the server offers, shown in the system prompt

Other options:
  --json                  Print the list as JSON
  --timeout <seconds>     Time limit for the whole sign-in (default: 300)`;

const HELP_HINT = chalk.dim(`Use "${APP_NAME} mcp --help" for usage.`);

const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;

async function configExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
		return false;
	}
}

interface McpCommandContext {
	cwd: string;
	agentDir: string;
	/** Defaults to `mcp-auth.json` in the agent directory. */
	credentials?: McpOAuthCredentialStore;
	/** Token of a pi provider, for servers with `auth.provider`. Defaults to the agent directory's `auth.json`. */
	providerToken?: (provider: string) => Promise<string | undefined>;
	/** Defaults to the platform browser. */
	openUrl?: (url: string) => boolean | undefined | Promise<boolean>;
	signal?: AbortSignal;
	createTransport?: McpTransportFactory;
	startTimeoutMs?: number;
	credentialEnvironment?: readonly string[];
	disabled?: boolean;
	homedir?: string;
	/** Defaults to console output. */
	log?: (line: string) => void;
	error?: (line: string) => void;
}

export interface McpCommandOptions extends Omit<McpCommandContext, "credentialEnvironment"> {
	credentialEnvironment?: readonly string[] | Promise<readonly string[]>;
}

interface ServerReport {
	name: string;
	scope: string;
	source: string;
	/** Project `mcp.json` that overrides `enabled`, `exposure`, or `toolExposure` of this global server. */
	override?: string;
	enabled: boolean;
	exposure: string;
	transport: string;
	/** The pi provider whose token the server receives, from `auth.provider`. */
	authProvider?: string;
	state: string;
	tools: string[];
	/** Tools whose exposure differs from the server's, from `toolExposure`. */
	toolExposure?: Record<string, string>;
	/** Whether the server offers resources. They are not listed: listing every one can take long. */
	resources?: true;
	error?: string;
	stderr?: string;
	omitted?: boolean;
	shortened?: number;
}

function describeTransport(entry: McpServerEntry): string {
	const { config } = entry;
	return "url" in config ? config.url : [config.command, ...(config.args ?? [])].join(" ");
}

function getAuthProvider(entry: McpServerEntry): string | undefined {
	return "url" in entry.config ? entry.config.auth?.provider : undefined;
}

function createConnection(
	entry: McpServerEntry,
	options: McpCommandContext,
	credentials: McpOAuthCredentialStore,
	providerToken: McpCommandOptions["providerToken"],
) {
	return new McpServerConnection({
		entry,
		cwd: options.cwd,
		createTransport: options.createTransport,
		startTimeoutMs: options.startTimeoutMs,
		credentialEnvironment: options.credentialEnvironment,
		credentials,
		providerToken,
		log: createMcpLog(options.agentDir),
	});
}

/** Short spellings of options. `-l`/`--local` match `pi install`. */
const OPTION_ALIASES = new Map([
	["-l", "--local"],
	["-h", "--help"],
]);

interface ParsedOptions {
	positional: string[];
	values: Map<string, string | true>;
	/** Values of `list` options, in order. */
	lists: Map<string, string[]>;
}

/**
 * Parse `--name value` options; returns undefined and reports unknown ones. `--` ends the options,
 * as does reaching `maxPositionals` positional arguments: the remaining arguments are positional,
 * so a command's own options (`add <server> <command> --flag`) are passed through.
 */
function parseOptions(
	args: string[],
	known: Record<string, "flag" | "value" | "list">,
	error: (line: string) => void,
	maxPositionals = Number.POSITIVE_INFINITY,
): ParsedOptions | undefined {
	const positional: string[] = [];
	const values = new Map<string, string | true>();
	const lists = new Map<string, string[]>();
	for (let index = 0; index < args.length; index++) {
		const typed = args[index];
		if (typed === undefined) break;
		const arg = OPTION_ALIASES.get(typed) ?? typed;
		if (arg === "--" || positional.length >= maxPositionals) {
			positional.push(...args.slice(arg === "--" ? index + 1 : index));
			break;
		}
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const name = arg.slice(2);
		const kind = known[name];
		if (!kind) {
			error(`Unknown option ${typed}.\n${HELP_HINT}`);
			return undefined;
		}
		if (kind === "flag") {
			values.set(name, true);
			continue;
		}
		const value = args[++index];
		if (value === undefined) {
			error(`${arg} needs a value.`);
			return undefined;
		}
		if (kind === "list") lists.set(name, [...(lists.get(name) ?? []), value]);
		else values.set(name, value);
	}
	return { positional, values, lists };
}

/** Run `pi mcp <args>` and return the exit code. */
export async function runMcpCommand(args: string[], input: McpCommandOptions): Promise<number> {
	const options: McpCommandContext = { ...input, credentialEnvironment: await input.credentialEnvironment };
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	if (options.disabled) {
		error("MCP is disabled");
		return 1;
	}
	const [command, ...rest] = args;
	// `add` looks for help among its own options only: the arguments of the server's command may hold `-h` too.
	const wantsHelp = command !== "add" && (args.includes("--help") || args.includes("-h"));
	if (command === undefined || command === "help" || wantsHelp) {
		log(HELP);
		return 0;
	}

	const projectConfig = getProjectPaths(options.cwd).mcp;
	if (command === "add" || command === "remove") {
		return command === "add"
			? add(rest, projectConfig, options, log, error)
			: remove(rest, projectConfig, options, log, error);
	}
	const projectTrusted = await new TrustStore(options.agentDir).isProjectTrusted(options.cwd);
	const loaded = await loadMcpConfig({ ...options, projectTrusted });
	const untrustedNote =
		!projectTrusted && (await configExists(projectConfig))
			? `${projectConfig} is ignored because the project is not trusted. Start ${APP_NAME} in the project to trust it.`
			: undefined;
	const credentials = options.credentials ?? new McpOAuthCredentialStore(options.agentDir);
	const providerToken = options.providerToken;
	options.signal?.throwIfAborted();

	switch (command) {
		case "list": {
			const parsed = parseOptions(rest, { json: "flag" }, error);
			if (!parsed) return 1;
			if (parsed.positional.length > 0) {
				error(`Usage: ${APP_NAME} mcp list [--json]\n${HELP_HINT}`);
				return 1;
			}
			return list(loaded, parsed.values.has("json"), untrustedNote, options, credentials, providerToken, log);
		}
		case "login":
		case "logout": {
			const parsed = parseOptions(
				rest,
				command === "login" ? { local: "flag", timeout: "value" } : { local: "flag" },
				error,
			);
			if (!parsed) return 1;
			const [name, ...extra] = parsed.positional;
			if (!name || extra.length > 0) {
				error(`Usage: ${APP_NAME} mcp ${command} <server> [-l]\n${HELP_HINT}`);
				return 1;
			}
			const entry = loaded.servers.find((server) => server.name === name);
			if (!entry) {
				const names = loaded.servers.map((server) => server.name);
				const suggestion = names.find((candidate) => editDistance(candidate, name) <= 2);
				error(
					`No MCP server named "${name}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}${untrustedNote ? ` ${untrustedNote}` : ""} Configured: ${names.join(", ") || "none"}.`,
				);
				return 1;
			}
			if (parsed.values.has("local") && entry.scope !== "project") {
				error(`MCP server "${name}" is defined in ${entry.source}, not in the project; omit --local.`);
				return 1;
			}
			const authProvider = getAuthProvider(entry);
			if (authProvider) {
				error(
					`MCP server "${name}" uses the credentials of provider "${authProvider}". Run "${APP_NAME} auth ${command} ${authProvider}".`,
				);
				return 1;
			}
			const connection = createConnection(entry, options, credentials, providerToken);
			const url = connection.oauthUrl;
			if (!url) {
				error(`MCP server "${name}" does not use OAuth. Only HTTP servers without an Authorization header do.`);
				return 1;
			}
			if (command === "logout") {
				const removed = await connection.signOut();
				log(removed ? `Signed out of MCP server "${name}".` : `No stored credentials for MCP server "${name}".`);
				return 0;
			}
			const timeout = Number(parsed.values.get("timeout") ?? DEFAULT_LOGIN_TIMEOUT_SECONDS);
			if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483) {
				error("--timeout must be a positive number of seconds.");
				return 1;
			}
			try {
				return await login(entry, connection, Math.max(1, Math.floor(timeout * 1000)), options, log, error);
			} finally {
				await connection.close();
			}
		}
		default:
			error(`Unknown mcp command "${command}".\n${HELP_HINT}`);
			return 1;
	}
}

/** Levenshtein distance, to suggest a configured server name for a mistyped one. */
function editDistance(a: string, b: string): number {
	let previous = [...Array(b.length + 1).keys()];
	for (const [i, left] of Array.from(a).entries()) {
		const current = [i + 1];
		for (const [j, right] of Array.from(b).entries()) {
			const removed = previous[j + 1] ?? Infinity;
			const inserted = current[j] ?? Infinity;
			const replaced = previous[j] ?? Infinity;
			current.push(Math.min(removed + 1, inserted + 1, replaced + Number(left !== right)));
		}
		previous = current;
	}
	return previous.at(-1) ?? 0;
}

/** Parse `KEY=VALUE` pairs of a repeatable option into a record. */
function parsePairs(option: string, pairs: string[] | undefined, error: (line: string) => void) {
	if (!pairs) return {};
	const entries: [string, string][] = [];
	for (const pair of pairs) {
		const separator = pair.indexOf("=");
		if (separator <= 0) {
			error(`--${option} expects KEY=VALUE, received an invalid pair.`);
			return undefined;
		}
		entries.push([pair.slice(0, separator), pair.slice(separator + 1)]);
	}
	return Object.fromEntries(entries);
}

async function add(
	args: string[],
	projectConfig: string,
	options: McpCommandContext,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const usage = `Usage: ${APP_NAME} mcp add <server> [options] (--url <url> | -- <command> [args...])\n${HELP_HINT}`;
	const parsed = parseOptions(
		args,
		{
			help: "flag",
			local: "flag",
			url: "value",
			env: "list",
			cwd: "value",
			header: "list",
			"bearer-token-env-var": "value",
			"oauth-client-id": "value",
			"oauth-client-secret": "value",
			"oauth-callback-port": "value",
			"oauth-client-name": "value",
			"oauth-client-registration": "value",
			exposure: "value",
			description: "value",
		},
		error,
		2,
	);
	if (!parsed) return 1;
	const { positional, values, lists } = parsed;
	if (values.has("help")) {
		log(HELP);
		return 0;
	}
	const [name, ...command] = positional;
	const url = values.get("url");
	if (!name || (url === undefined) === (command.length === 0)) {
		error(usage);
		return 1;
	}
	const value = (option: string) => {
		const found = values.get(option);
		return typeof found === "string" ? found : undefined;
	};
	const exposure = value("exposure");
	const httpOnly = [
		"header",
		"bearer-token-env-var",
		"oauth-client-id",
		"oauth-client-secret",
		"oauth-callback-port",
		"oauth-client-name",
		"oauth-client-registration",
	];
	const stdioOnly = ["env", "cwd"];
	const misplaced = (url === undefined ? httpOnly : stdioOnly).find(
		(option) => values.has(option) || lists.has(option),
	);
	if (misplaced) {
		error(`--${misplaced} only applies to ${url === undefined ? "HTTP servers (--url)" : "stdio servers"}.`);
		return 1;
	}

	let config: Record<string, unknown>;
	if (typeof url === "string") {
		const headers = parsePairs("header", lists.get("header"), error);
		if (!headers) return 1;
		const bearer = value("bearer-token-env-var");
		if (bearer !== undefined) {
			if (
				!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bearer) ||
				Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
			) {
				error("--bearer-token-env-var requires a variable name and cannot be combined with an Authorization header");
				return 1;
			}
			headers.Authorization = `Bearer \${${bearer}}`;
		}
		const port = value("oauth-callback-port");
		const oauth = {
			...(value("oauth-client-id") === undefined ? {} : { clientId: value("oauth-client-id") }),
			...(value("oauth-client-secret") === undefined ? {} : { clientSecret: value("oauth-client-secret") }),
			...(port === undefined ? {} : { callbackPort: Number(port) }),
			...(value("oauth-client-name") === undefined ? {} : { clientName: value("oauth-client-name") }),
			...(value("oauth-client-registration") === undefined
				? {}
				: { clientRegistration: value("oauth-client-registration") }),
		};
		config = {
			url,
			...(Object.keys(headers).length > 0 ? { headers } : {}),
			...(Object.keys(oauth).length > 0 ? { oauth } : {}),
		};
	} else {
		const env = parsePairs("env", lists.get("env"), error);
		if (!env) return 1;
		const [executable, ...commandArgs] = command;
		config = {
			command: executable,
			...(commandArgs.length > 0 ? { args: commandArgs } : {}),
			...(Object.keys(env).length > 0 ? { env } : {}),
			...(value("cwd") === undefined ? {} : { cwd: value("cwd") }),
		};
	}
	if (exposure !== undefined) config.exposure = exposure;
	const description = value("description");
	if (description !== undefined) config.description = description;
	const validated = validateMcpServerConfig(name, config);
	if (typeof validated === "string") {
		error(validated);
		return 1;
	}

	const project = values.has("local");
	const path = project ? projectConfig : getAgentPaths(options.agentDir).mcp;
	const scope = project ? "project" : "global";
	let replaced: boolean;
	try {
		replaced = await addMcpServerConfig(path, name, validated);
	} catch (addError) {
		error(`Could not update ${path}: ${errorMessage(addError)}`);
		return 1;
	}
	log(`${replaced ? "Replaced" : "Added"} ${scope} MCP server "${name}" in ${path}.`);
	if (project && !(await new TrustStore(options.agentDir).isProjectTrusted(options.cwd))) {
		log(`The project is not trusted, so ${path} is ignored until you start ${APP_NAME} in the project and trust it.`);
	}
	// HTTP servers without an Authorization header may use OAuth.
	const mayNeedSignIn = "url" in validated && usesOAuth(validated);
	log(
		`Check it with: ${APP_NAME} mcp list${mayNeedSignIn ? `. If it requires sign-in: ${APP_NAME} mcp login ${name}` : ""}`,
	);
	return 0;
}

async function remove(
	args: string[],
	projectConfig: string,
	options: McpCommandContext,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const parsed = parseOptions(args, { local: "flag" }, error);
	if (!parsed) return 1;
	const [name, ...extra] = parsed.positional;
	if (!name || extra.length > 0) {
		error(`Usage: ${APP_NAME} mcp remove <server> [-l]\n${HELP_HINT}`);
		return 1;
	}
	const project = parsed.values.has("local");
	const globalConfig = getAgentPaths(options.agentDir).mcp;
	const path = project ? projectConfig : globalConfig;
	const scope = project ? "project" : "global";
	let removed: boolean;
	try {
		removed = await removeMcpServerConfig(path, name);
	} catch (removeError) {
		error(`Could not update ${path}: ${errorMessage(removeError)}`);
		return 1;
	}
	if (removed) {
		log(`Removed ${scope} MCP server "${name}" from ${path}.`);
		return 0;
	}
	const projectTrusted = await new TrustStore(options.agentDir).isProjectTrusted(options.cwd);
	const other = (await loadMcpConfig({ ...options, projectTrusted })).servers.find(
		(server) => server.name === name && server.scope !== scope,
	);
	error(
		`No ${scope} MCP server named "${name}" in ${path}.${other ? ` It is defined in ${other.source}${other.scope === "project" ? "; use --local" : "; omit --local"}.` : ""}`,
	);
	return 1;
}

async function list(
	loaded: LoadedMcpConfig,
	json: boolean,
	untrustedNote: string | undefined,
	options: McpCommandContext,
	credentials: McpOAuthCredentialStore,
	providerToken: McpCommandOptions["providerToken"],
	log: (line: string) => void,
): Promise<number> {
	const reportServer = async (entry: McpServerEntry): Promise<ServerReport> => {
		const authProvider = getAuthProvider(entry);
		const report: ServerReport = {
			name: entry.name,
			scope: entry.scope ?? "global",
			source: entry.source,
			...(entry.override ? { override: entry.override } : {}),
			enabled: entry.config.enabled !== false,
			exposure: entry.config.exposure ?? "codemode",
			transport: describeTransport(entry),
			...(authProvider ? { authProvider } : {}),
			state: "disabled",
			tools: [],
		};
		if (!report.enabled) return report;
		const connection = createConnection(entry, options, credentials, providerToken);
		try {
			await (options.signal ? untilAborted(connection.open(), options.signal) : connection.open());
		} catch {
			// The connection records the state and error.
		}
		report.state = connection.state;
		report.tools = [...connection.tools.keys()];
		const overrides = [...connection.tools.values()].flatMap((tool) => {
			const exposure = getMcpToolExposure(entry.config, tool.name);
			return exposure === report.exposure ? [] : [[tool.name, exposure] as const];
		});
		if (overrides.length > 0) report.toolExposure = Object.fromEntries(overrides);
		if (connection.resources) report.resources = true;
		if (connection.omitted) report.omitted = true;
		if (connection.shortened) report.shortened = connection.shortened;
		if (connection.stderr) report.stderr = connection.stderr;
		if (connection.state !== "connected" && connection.error) report.error = connection.error;
		await connection.close();
		return report;
	};
	const reports: ServerReport[] = [];
	for (let index = 0; index < loaded.servers.length; index += 8) {
		options.signal?.throwIfAborted();
		reports.push(...(await Promise.all(loaded.servers.slice(index, index + 8).map(reportServer))));
	}
	const failed = loaded.errors.length > 0 || reports.some((report) => report.enabled && report.state !== "connected");

	if (json) {
		log(
			JSON.stringify(
				{ servers: reports, errors: loaded.errors, ...(untrustedNote ? { note: untrustedNote } : {}) },
				null,
				2,
			),
		);
		return failed ? 1 : 0;
	}
	if (reports.length === 0 && loaded.errors.length === 0) {
		log(`No MCP servers configured. Add them to ${getAgentPaths(options.agentDir).mcp} or .pi/mcp.json.`);
	}
	for (const report of reports) {
		const state =
			report.state === "connected"
				? `connected, ${report.tools.length} tool${report.tools.length === 1 ? "" : "s"}`
				: report.state === "needs-auth"
					? "needs sign-in"
					: report.state;
		log(`${report.name}: ${state} (${report.exposure}, ${report.scope})`);
		log(`  ${report.transport}`);
		if (report.override) log(`  project override: ${report.override}`);
		if (report.state === "needs-auth") {
			log(
				report.authProvider
					? `  sign in with: /login ${report.authProvider} in ${APP_NAME}`
					: `  sign in with: ${APP_NAME} mcp login ${report.name}`,
			);
		}
		if (report.tools.length > 0) {
			const tools = report.tools.map((tool) => {
				const exposure = report.toolExposure?.[tool];
				return exposure ? `${tool} [${exposure}]` : tool;
			});
			log(`  tools: ${tools.join(", ")}`);
		}
		if (report.resources) log("  offers resources");
		if (report.omitted) log("  Additional tools omitted after 128");
		if (report.shortened) log(`  ${report.shortened} descriptions limited to 1024 characters`);
		if (report.stderr) log(`  stderr: ${report.stderr}`);
		if (report.error) log(`  ${report.error.split("\n").join("\n  ")}`);
	}
	for (const configError of loaded.errors) log(`config error: ${configError}`);
	if (untrustedNote) log(untrustedNote);
	return failed ? 1 : 0;
}

async function login(
	entry: McpServerEntry,
	connection: McpServerConnection,
	timeoutMs: number,
	options: McpCommandContext,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const { name } = entry;
	const deadline = AbortSignal.timeout(timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	// Connecting first answers whether a sign-in is needed and records the server's challenge.
	try {
		await untilAborted(connection.open(), signal);
		log(`Already signed in to MCP server "${name}" (${connection.tools.size} tools).`);
		return 0;
	} catch {
		if (connection.state !== "needs-auth") {
			error(`MCP server "${name}" failed to connect: ${connection.error ?? "unknown error"}`);
			return 1;
		}
	}

	const openUrl = options.openUrl ?? openBrowser;
	const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true && options.openUrl === undefined;
	if (!interactive && !options.openUrl) {
		error("MCP login requires a user at an interactive terminal");
		return 1;
	}
	try {
		await connection.signIn(
			{
				showAuthorizationUrl: (authorizationUrl) => {
					log(`Sign in to MCP server "${name}" in your browser:\n${authorizationUrl.href}`);
					void Promise.resolve(openUrl(authorizationUrl.href)).then(
						(opened) => {
							if (opened === false) log("Open the URL manually to continue signing in");
						},
						(failure) => error(`Could not open browser: ${errorMessage(failure)}`),
					);
				},
				promptForRedirectUrl: (signal) => waitForRedirectUrl(signal, interactive),
			},
			signal,
		);
	} catch (signInError) {
		error(
			signInError instanceof McpSignInCancelledError
				? `Sign-in to MCP server "${name}" was cancelled or not completed within ${Math.round(timeoutMs / 1000)} seconds.`
				: `Sign-in to MCP server "${name}" failed: ${errorMessage(signInError)}`,
		);
		return 1;
	}
	try {
		await untilAborted(connection.reconnect(), signal);
	} catch (connectError) {
		error(`Signed in, but ${errorMessage(connectError)}`);
		return 1;
	}
	log(`Signed in to MCP server "${name}" (${connection.tools.size} tools).`);
	return 0;
}

/**
 * The pasted redirect URL in a terminal; otherwise only the browser callback can finish the sign-in.
 * Resolves to undefined on cancellation or EOF, or when the callback arrives or the sign-in times out.
 */
async function waitForRedirectUrl(signal: AbortSignal, interactive: boolean): Promise<string | undefined> {
	if (!interactive) {
		if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
		return undefined;
	}
	const terminal = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return await terminal.question("If the browser cannot reach this machine, paste the URL it was redirected to: ", {
			signal,
		});
	} catch (error) {
		if (!signal.aborted && !(error instanceof Error && "code" in error && error.code === "ERR_USE_AFTER_CLOSE"))
			throw error;
		return undefined;
	} finally {
		terminal.close();
	}
}
