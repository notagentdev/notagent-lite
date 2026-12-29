import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import {
	type CapturedProcess,
	captureOwned,
	type OwnedProcess,
	type ShellRunner,
	spawnOwned,
} from "../../process/index.ts";
import { isObject } from "../load.ts";
import { type ParsedOutput, parseClaudeOutput } from "./output.ts";
import type {
	ClaudeHook,
	ClaudeHookConfig,
	ClaudeHookEvent,
	ClaudeHookRun,
	CommandHandler,
	HttpHandler,
	McpToolHandler,
	PromptHandler,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const PIPE_DRAIN_MS = 10_000;
const DEFAULT_SECONDS: Readonly<Record<string, number>> = {
	UserPromptSubmit: 30,
	Interrupt: 30,
	PreModelSwitch: 30,
	PostModelSwitch: 30,
	MessageDisplay: 10,
	SessionEnd: 1.5,
};
const ENV_FILE_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set(["SessionStart", "Setup", "CwdChanged", "FileChanged"]);
/** Exit code 2 of these events sends the model back to work, which cannot repair a missing script. */
const CONTINUING_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"Stop",
	"SubagentStop",
	"TaskCompleted",
	"TeammateIdle",
]);
const GUARD_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set(["PreToolUse", "PermissionRequest", "PreSkillShellCommand"]);

export interface McpAnswer {
	content: readonly unknown[];
	isError: boolean;
}

export interface JudgeAnswer {
	ok: boolean;
	reason?: string;
	impossible?: boolean;
}

export interface JudgeRequest {
	event: ClaudeHookEvent;
	handler: PromptHandler;
	/** The hook text with the hook input in it. */
	prompt: string;
}

/** What the handlers need from the session. */
export interface HandlerPorts {
	projectDir: string;
	config: Pick<ClaudeHookConfig, "allowedHttpHookUrls" | "httpHookAllowedEnvVars" | "disabled">;
	/** The shell for each `shell` value; `gitBash` is false on Windows without Git Bash. */
	shells: () => Promise<{ bash: ShellRunner; gitBash: boolean; powershell: () => Promise<ShellRunner> }>;
	envFile: () => Promise<string>;
	effort: () => string | undefined;
	/** Undefined when the server or the tool is not available. */
	callMcpTool: (
		handler: McpToolHandler,
		input: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<McpAnswer | undefined>;
	judge: (request: JudgeRequest, signal: AbortSignal) => Promise<JudgeAnswer>;
	env?: NodeJS.ProcessEnv;
	fetch?: typeof fetch;
}

export function timeoutMs(hook: ClaudeHook): number {
	const { handler, event } = hook;
	if (handler.timeout !== undefined) return Math.min(Math.ceil(handler.timeout * 1000), 2_147_483_647);
	if (handler.type === "agent") return 60_000;
	return (DEFAULT_SECONDS[event] ?? (handler.type === "prompt" ? 30 : 600)) * 1000;
}

/** How a hook is named in messages. */
export function describeHandler({ handler }: ClaudeHook): string {
	switch (handler.type) {
		case "command":
			return [handler.command, ...(handler.args ?? [])].join(" ");
		case "http":
			return handler.url;
		case "mcp_tool":
			return `${handler.server}/${handler.tool}`;
		default:
			return handler.prompt.length > 80 ? `${handler.prompt.slice(0, 79)}…` : handler.prompt;
	}
}

type Verdict = Omit<ClaudeHookRun, "hook">;

/** A failure blocks the action only when the hook asks for it. */
function failure(hook: ClaudeHook, message: string, timedOut = false): Verdict {
	const { handler, event } = hook;
	const strict = "onFailure" in handler && handler.onFailure === "block" && !CONTINUING_EVENTS.has(event);
	const extra = timedOut ? { timedOut } : {};
	if (!strict) return { status: "error", message, ...extra };
	const cause = `${timedOut ? "timed out" : "failed"}; blocking because onFailure is "block"`;
	return { status: "blocked", message: message ? `${cause}\n${message}` : cause, failed: true, ...extra };
}

function blockReason(output: ParsedOutput): string | undefined {
	if (output.kind !== "json") return undefined;
	const { decision, reason, specific } = output.output;
	if (decision === "block" && reason) return reason;
	return specific?.permissionDecision === "deny" ? specific.permissionDecisionReason : undefined;
}

function applied(output: ParsedOutput): Verdict {
	if (output.kind === "text") return { status: "success", text: output.text };
	if (output.kind === "json") return { status: "success", output: output.output };
	return { status: "success" };
}

function readCommand(hook: ClaudeHook, run: CapturedProcess, strictExit: boolean): Verdict {
	const { outcome } = run;
	const stderr = run.stderr.trim();
	if (outcome.kind === "aborted") return { status: "cancelled" };
	const guarded = (message: string, timedOut = false): Verdict => {
		if (!strictExit) return failure(hook, message, timedOut);
		const cause = `${timedOut ? "timed out" : "failed"}; blocking because Git Bash wasn't found, so only exit code 0 or 2 counts as this hook's verdict.`;
		return { status: "blocked", message: message ? `${cause}\n${message}` : cause, failed: true };
	};
	if (outcome.kind === "timeout") return guarded(`timed out after ${timeoutMs(hook) / 1000}s`, true);
	if (outcome.kind === "spawn-error") return guarded(outcome.error.message);
	if (run.truncated) return guarded("The hook printed more output than can be read");
	const code = outcome.kind === "exited" ? outcome.code : undefined;
	const output = parseClaudeOutput(run.stdout, hook.event);
	if (code === 2) {
		const lenient =
			CONTINUING_EVENTS.has(hook.event) || (hook.event === "UserPromptSubmit" && hook.origin.kind === "plugin");
		if (lenient && output.kind === "empty" && /no such file|can't open/i.test(stderr))
			return { status: "error", message: stderr };
		return {
			status: "blocked",
			message: blockReason(output) ?? (stderr || "No stderr output"),
			...(output.kind === "json" ? { output: output.output } : {}),
		};
	}
	if (code === 0) return output.kind === "invalid" ? guarded(output.error) : applied(output);
	const status = code === undefined ? "was stopped by a signal" : `exited with code ${code}`;
	const strict = strictExit || ("onFailure" in hook.handler && hook.handler.onFailure === "block");
	if (output.kind === "json" && !strict) return applied(output);
	return guarded(output.kind === "invalid" ? output.error : stderr || status);
}

type Placeholders = Readonly<Record<string, string>>;

function placeholders(hook: ClaudeHook, projectDir: string): Placeholders {
	const { pluginRoot, pluginData } = hook.origin;
	return {
		CLAUDE_PROJECT_DIR: projectDir,
		...(pluginRoot === undefined ? {} : { CLAUDE_PLUGIN_ROOT: pluginRoot }),
		...(pluginData === undefined ? {} : { CLAUDE_PLUGIN_DATA: pluginData }),
	};
}

function fill(text: string, values: Placeholders): string {
	return text.replace(/\$\{(CLAUDE_[A-Z_]+)\}/g, (all, name: string) => values[name] ?? all);
}

export interface StartedCommand {
	child: OwnedProcess;
	/** Windows without Git Bash runs the hook in PowerShell, where a foreign exit code is no verdict. */
	strictExit: boolean;
}

/** Starts a command hook. Background hooks run without a deadline unless they can wake the model. */
export async function startCommand(
	hook: ClaudeHook & { handler: CommandHandler },
	input: string,
	cwd: string,
	ports: HandlerPorts,
	signal: AbortSignal,
	deadline: number | undefined = timeoutMs(hook),
): Promise<StartedCommand> {
	const { handler, origin } = hook;
	const values = placeholders(hook, ports.projectDir);
	if (origin.pluginData !== undefined) await mkdir(origin.pluginData, { recursive: true });
	const { CLAUDE_EFFORT: _inherited, ...inherited } = ports.env ?? process.env;
	const effort = ports.effort();
	const env: NodeJS.ProcessEnv = { ...inherited, ...values, ...(effort ? { CLAUDE_EFFORT: effort } : {}) };
	delete env.CLAUDE_ENV_FILE;
	const options = {
		// The session's directory can be gone, for example after a worktree was removed.
		cwd: existsSync(cwd) ? cwd : homedir(),
		env,
		stdin: input,
		signal,
		timeoutMs: deadline,
		drainMs: PIPE_DRAIN_MS,
		afterDrain: "abandon" as const,
	};
	const withEnvFile = async () => {
		if (ENV_FILE_EVENTS.has(hook.event)) env.CLAUDE_ENV_FILE = await ports.envFile();
	};
	if (handler.args) {
		await withEnvFile();
		return {
			child: spawnOwned(
				fill(handler.command, values),
				handler.args.map((argument) => fill(argument, values)),
				options,
			),
			strictExit: false,
		};
	}
	if (origin.kind === "plugin" && handler.command.includes("$" + "{user_config."))
		throw new Error("A shell command cannot use user_config placeholders. Set args to start the program directly.");
	const shells = await ports.shells();
	const powershell = handler.shell === "powershell" || (handler.shell === undefined && !shells.gitBash);
	if (!powershell) {
		await withEnvFile();
		return { child: await shells.bash.run(handler.command, options), strictExit: false };
	}
	const command = handler.command.replace(/\$\{(CLAUDE_(?:PROJECT_DIR|PLUGIN_ROOT|PLUGIN_DATA))\}/g, "$${env:$1}");
	const shell = await shells.powershell();
	return {
		child: await shell.run(command, options),
		strictExit: !shells.gitBash && handler.onFailure === undefined && GUARD_EVENTS.has(hook.event),
	};
}

export function captureCommand({ child }: StartedCommand): Promise<CapturedProcess> {
	return captureOwned(child, MAX_OUTPUT_BYTES);
}

async function runCommand(
	hook: ClaudeHook & { handler: CommandHandler },
	input: string,
	cwd: string,
	ports: HandlerPorts,
	signal: AbortSignal,
): Promise<Verdict> {
	const started = await startCommand(hook, input, cwd, ports, signal);
	return readCommand(hook, await captureCommand(started), started.strictExit);
}

function urlAllowed(url: string, patterns: readonly string[] | undefined): boolean {
	if (!patterns) return true;
	return patterns.some((pattern) => {
		const body = pattern
			.split("*")
			.map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&"))
			.join(".*");
		return new RegExp(`^${body}$`).test(url);
	});
}

function headerValues(handler: HttpHandler, ports: HandlerPorts): Record<string, string> {
	const env = ports.env ?? process.env;
	const permitted = ports.config.httpHookAllowedEnvVars;
	const allowed = new Set(
		(handler.allowedEnvVars ?? []).filter((name) => permitted === undefined || permitted.includes(name)),
	);
	return Object.fromEntries(
		Object.entries(handler.headers ?? {}).map(([name, value]) => [
			name,
			value
				.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (...[, braced, bare]: string[]) => {
					const variable = braced ?? bare ?? "";
					return allowed.has(variable) ? (env[variable] ?? "") : "";
				})
				// A line break in a value could add headers.
				.replace(/[\r\n\0]/g, ""),
		]),
	);
}

async function runHttp(
	hook: ClaudeHook & { handler: HttpHandler },
	input: string,
	ports: HandlerPorts,
	signal: AbortSignal,
): Promise<Verdict> {
	const { handler } = hook;
	if (!urlAllowed(handler.url, ports.config.allowedHttpHookUrls))
		return failure(hook, `${handler.url} is not in allowedHttpHookUrls`);
	const response = await (ports.fetch ?? fetch)(handler.url, {
		method: "POST",
		headers: { ...headerValues(handler, ports), "Content-Type": "application/json" },
		body: input,
		signal,
		// A redirect could leave the allowed URLs.
		redirect: ports.config.allowedHttpHookUrls ? "error" : "follow",
	});
	const body = await response.text();
	if (!response.ok) return failure(hook, `HTTP ${response.status} from ${handler.url}`);
	const output = parseClaudeOutput(body, hook.event);
	if (output.kind === "empty" || output.kind === "json") return applied(output);
	return failure(hook, output.kind === "invalid" ? output.error : `${handler.url} did not answer with a JSON object`);
}

function lookup(source: unknown, path: string): unknown {
	let value = source;
	for (const key of path.split(".")) {
		if (Array.isArray(value)) value = value[Number(key)];
		else if (isObject(value) && Object.hasOwn(value, key)) value = value[key];
		else return undefined;
	}
	return value;
}

function substitute(value: unknown, source: unknown): unknown {
	if (typeof value === "string")
		return value.replace(/\$\{([^{}]+)\}/g, (...[, path]: string[]) => {
			const found = lookup(source, path?.trim() ?? "");
			return found === undefined || found === null ? "" : typeof found === "string" ? found : JSON.stringify(found);
		});
	if (Array.isArray(value)) return value.map((item) => substitute(item, source));
	if (isObject(value))
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, source)]));
	return value;
}

async function runMcpTool(
	hook: ClaudeHook & { handler: McpToolHandler },
	input: string,
	ports: HandlerPorts,
	signal: AbortSignal,
): Promise<Verdict> {
	const { handler, event } = hook;
	const label = `MCP tool "${handler.tool}" on server "${handler.server}"`;
	const args = substitute(handler.input ?? {}, JSON.parse(input));
	const answer = await ports.callMcpTool(handler, isObject(args) ? args : {}, signal);
	if (!answer) return failure(hook, `${label} is not available`);
	const texts = answer.content.flatMap((block) =>
		isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
	);
	if (answer.isError) return failure(hook, texts.join("\n") || `${label} failed`);
	if (answer.content.length && !texts.length) {
		const message = `${label} answered without its text, so this hook gave no verdict`;
		return event === "PreToolUse" ? { status: "blocked", message } : failure(hook, message);
	}
	const output = texts.length === 1 ? parseClaudeOutput(texts[0] ?? "", event) : ({ kind: "empty" } as const);
	const strict = handler.onFailure === "block";
	if (output.kind === "invalid") return failure(hook, output.error);
	if (strict && (texts.length > 1 || output.kind === "text"))
		return failure(hook, `${label} did not answer with a JSON object`);
	// Other text of a tool is a report for its own callers, not context.
	return output.kind === "text" ? { status: "success" } : applied(output);
}

function judgePrompt(prompt: string, input: string): string {
	let used = false;
	const text = prompt.replace(/\\\$|\$ARGUMENTS/g, (token) => {
		if (token === "\\$") return "$";
		used = true;
		return input;
	});
	return used ? text : `${text}\n\n${input}`;
}

async function runJudge(
	hook: ClaudeHook & { handler: PromptHandler },
	input: string,
	ports: HandlerPorts,
	signal: AbortSignal,
): Promise<Verdict> {
	const { handler, event } = hook;
	const answer = await ports.judge({ event, handler, prompt: judgePrompt(handler.prompt, input) }, signal);
	if (answer.ok || event === "PermissionRequest" || event === "PermissionDenied") return { status: "success" };
	const message = answer.reason?.trim() || "The condition of the hook is not met";
	if (event === "Stop" || event === "SubagentStop")
		return answer.impossible && handler.type === "prompt" ? { status: "success" } : { status: "blocked", message };
	const continues = handler.type === "agent" || handler.continueOnBlock === true;
	const endsTurn = (event === "PreToolUse" || event === "PostToolUse") && !continues;
	return { status: "blocked", message, ...(endsTurn ? { endsTurn } : {}) };
}

/** Runs one hook to its verdict. Never rejects. */
export async function runHandler(
	hook: ClaudeHook,
	input: string,
	cwd: string,
	ports: HandlerPorts,
	signal: AbortSignal,
): Promise<ClaudeHookRun> {
	const { handler } = hook;
	if (signal.aborted) return { hook, status: "cancelled" };
	if (handler.type === "command") {
		try {
			return { hook, ...(await runCommand({ ...hook, handler }, input, cwd, ports, signal)) };
		} catch (error) {
			return { hook, ...failure(hook, error instanceof Error ? error.message : String(error)) };
		}
	}
	const limit = AbortSignal.timeout(timeoutMs(hook));
	const bounded = AbortSignal.any([signal, limit]);
	const stopped = Promise.withResolvers<never>();
	const stop = () => stopped.reject(bounded.reason);
	bounded.addEventListener("abort", stop, { once: true });
	try {
		const work =
			handler.type === "http"
				? runHttp({ ...hook, handler }, input, ports, bounded)
				: handler.type === "mcp_tool"
					? runMcpTool({ ...hook, handler }, input, ports, bounded)
					: runJudge({ ...hook, handler }, input, ports, bounded);
		return { hook, ...(await Promise.race([work, stopped.promise])) };
	} catch (error) {
		if (signal.aborted) return { hook, status: "cancelled" };
		if (limit.aborted) return { hook, ...failure(hook, `timed out after ${timeoutMs(hook) / 1000}s`, true) };
		const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
		return { hook, ...failure(hook, `${error instanceof Error ? error.message : String(error)}${cause}`) };
	} finally {
		bounded.removeEventListener("abort", stop);
	}
}
