import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage, AgentToolCall, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	contentText,
	type Model,
	type TextContent,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import type { RunOutcome } from "../agent/index.ts";
import type {
	ElicitationAnswer,
	ElicitationPolicy,
	ElicitationRequest,
	ExtensionMode,
	SessionStartEvent,
} from "../extensions/index.ts";
import {
	type BackgroundResult,
	type ClaudeHook,
	ClaudeHookDispatcher,
	type ClaudeHookEvent,
	type ClaudeInvocation,
	type ClaudeResult,
	claudeToolName,
	describeHandler,
	fromClaudeInput,
	fromClaudeResponse,
	type McpAnswer,
	type McpToolHandler,
	originLabel,
	plainAssignments,
	recoverClaudeHooks,
	reminder,
	skillHooks,
	toClaudeInput,
	toClaudeResponse,
	toolResultContent,
	toolSubjects,
} from "../hooks/index.ts";
import { resolveShellBackend, type ShellRunner } from "../process/index.ts";
import type { Skill } from "../resources/index.ts";
import type { CustomMessage } from "../session/index.ts";
import type { ShellEnvironment } from "../tools/index.ts";
import { judgeHook } from "./claude-judge.ts";
import { type FileChangeKind, FileWatch } from "./file-watch.ts";
import { measureContext } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { errorText } from "./retry.ts";
import { loadConfiguredClaudeHooks } from "./workspace.ts";

type Result = AgentToolCallOutcome["result"];
type Fields = Record<string, unknown>;
type RunOptions = Omit<ClaudeInvocation, "event" | "input"> & { signal?: AbortSignal };

export type ModelSwitchSource = "command" | "picker" | "sdk";
type ModelContext = { message?: CustomMessage; settled: Promise<void> };

const STOP_BLOCK_CAP = 8;
const AWAY_NOTICE_MS = 6_000;
const IDLE_NOTICE_MS = 60_000;
const MODEL_CONTEXT_WAIT_MS = 5_000;
const CACHE_LIFETIME_MS = 5 * 60_000;
const MAX_TASK_TEXT = 1_000;
const MAX_INSTRUCTIONS = 10_000;
const NO_UI_DEFER = "The hook deferred this call, but this run cannot be resumed at a tool call.";
/** Events without a use for a block. Their hooks report it to the user. */
const NOTICE_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"SessionStart",
	"SessionEnd",
	"FileChanged",
	"PostCompact",
	"PostModelSwitch",
]);

/** Text from hooks for the model. The transcript does not show it. */
export const HOOK_CONTEXT_TYPE = "hook_context";

export function hookContext(texts: readonly string[]): CustomMessage & { content: TextContent[] } {
	return {
		role: "custom",
		customType: HOOK_CONTEXT_TYPE,
		content: texts.map((text) => ({ type: "text", text: reminder(text) })),
		display: false,
		timestamp: Date.now(),
	};
}

function shorten(text: string): string {
	const rest = text.length - MAX_TASK_TEXT;
	return rest > 0 ? `${text.slice(0, MAX_TASK_TEXT)}… [+${rest} chars]` : text;
}

function lastAssistant(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	return messages.findLast((message) => message.role === "assistant");
}

/** The `error` value of a StopFailure hook for a provider error text. */
export function stopFailureKind(text: string): string {
	const status = /\b([45]\d\d)\b/.exec(text)?.[1];
	if (/credit|billing|payment|insufficient.{0,20}(?:funds|balance|quota)/i.test(text) || status === "402")
		return "billing_error";
	if (status === "429" || /rate.?limit|too many requests|usage limit/i.test(text)) return "rate_limit";
	if (status === "401" || status === "403" || /api key|unauthori[sz]ed|authenticat|credentials/i.test(text))
		return "authentication_failed";
	if (status === "404" || /model.{0,40}(?:not found|does not exist)/i.test(text)) return "model_not_found";
	if (/max(?:imum)?.output.tokens|output token limit/i.test(text)) return "max_output_tokens";
	if (status?.startsWith("5") || /overloaded|server error|internal error/i.test(text)) return "server_error";
	if (status?.startsWith("4") || /invalid.request/i.test(text)) return "invalid_request";
	return "unknown";
}

/** What the hooks answered to a request of an MCP server. A refusal counts more than any other answer. */
function elicitationAnswer(result: ClaudeResult | undefined): ElicitationAnswer | undefined {
	if (!result) return undefined;
	const answers = result.runs.flatMap(({ status, output }): ElicitationAnswer[] => {
		const { action, content } = output?.specific ?? {};
		return status === "success" && action ? [action === "accept" ? { action, content } : { action }] : [];
	});
	if (result.blocks.length || answers.some(({ action }) => action === "decline")) return { action: "decline" };
	return answers[0];
}

/** Runs the hooks in Claude Code format for one session generation and applies their answers. */
export class ClaudeHooks {
	readonly #generation: Generation;
	readonly #mode: ExtensionMode | undefined;
	readonly #dispatcher: ClaudeHookDispatcher;
	readonly #lifetime = new AbortController();
	readonly #watch: FileWatch;
	/** A pending or vetoed change stays out of the session until this file gets approval. */
	readonly #configChanges = new Map<string, symbol>();
	#watchPaths: readonly string[] = [];
	#directory?: Promise<string>;
	#ready: Promise<void> = Promise.resolve();
	#modelContext?: ModelContext;
	#promptId?: string;
	#turnId: string = randomUUID();
	#turnStopped = false;
	#interrupted?: "permission_denied";
	#idle?: NodeJS.Timeout;
	readonly #awayTimers = new Set<NodeJS.Timeout>();
	#asyncStart?: string;
	readonly #displayed = new WeakMap<AgentMessage, Promise<string>>();
	// The journal retains the model's original call. A batch reports the arguments the tool actually received.
	#batchInputs = new WeakMap<Pick<AgentToolCall, "id" | "name">, unknown>();
	#closed = false;
	/** Starts a turn with the message of an `asyncRewake` hook. */
	wake?: (message: CustomMessage) => Promise<void>;
	/** The first prompt of a non-interactive run, from a SessionStart hook. */
	initialUserMessage?: string;

	constructor(generation: Generation, mode: ExtensionMode | undefined) {
		this.#generation = generation;
		this.#mode = mode;
		const { dependencies, events, cwd } = generation;
		const config = dependencies.claudeHooks ?? { hooks: [], files: [] };
		this.#watch = new FileWatch(
			(path, kind) => generation.detach(this.#fileChanged(path, kind)),
			(error) => events.emit({ type: "observer_error", error }),
		);
		let shells: ReturnType<typeof this.resolveShells> | undefined;
		this.#dispatcher = new ClaudeHookDispatcher({
			hooks: config.hooks,
			config,
			cwd,
			projectDir: cwd,
			singleRun: mode === "print" || mode === "json",
			shells: () => (shells ??= this.resolveShells()),
			envFile: async () => join(await this.#scratch(), "env.sh"),
			outputDir: () => this.#scratch(),
			effort: () => this.#effort,
			callMcpTool: (handler, input, signal) => this.#callMcpTool(handler, input, signal),
			judge: (request, signal) => judgeHook(generation, request, signal),
			onBackground: (result) => this.#background(result),
			onFailure: ({ hook, message }, label) =>
				this.#notice(`${label} hook error: [${describeHandler(hook)}]: ${message ?? "failed"}`),
			onSystemMessage: (message, label) => events.emit({ type: "hook_message", level: "info", message, label }),
			onTerminalSequence: (sequence) => events.emit({ type: "terminal_sequence", sequence }),
			onStatus: (message) => events.emit({ type: "hook_status", message }),
		});
	}

	get hooks(): readonly ClaudeHook[] {
		return this.#dispatcher.hooks;
	}

	/** `disableAllHooks` of a notagent-lite file, which applies to hooks in native format too. */
	get disabled(): boolean {
		return this.#dispatcher.disabled;
	}

	has(event: ClaudeHookEvent): boolean {
		return !this.#closed && this.#dispatcher.has(event);
	}

	get #effort(): string | undefined {
		const { thinking } = this.#generation;
		return thinking === "off" ? undefined : thinking === "minimal" ? "low" : thinking;
	}

	private async resolveShells() {
		const { hookShell, shell } = this.#generation.dependencies;
		const runner = hookShell ?? shell;
		const isBash = runner.dialect === "bash";
		// Git for Windows is optional. Everywhere else a POSIX shell exists.
		const bash = isBash ? runner : await resolveShellBackend({ shell: "bash" }).catch(() => undefined);
		let powershell: Promise<ShellRunner> | undefined;
		return {
			bash: bash ?? runner,
			gitBash: bash !== undefined,
			powershell: () =>
				(powershell ??= isBash
					? resolveShellBackend({ shell: "pwsh" }).catch(() => resolveShellBackend({ shell: "powershell" }))
					: Promise.resolve(runner)),
		};
	}

	/** Files of this session: the environment file and output that is too long for the conversation. */
	async #scratch(): Promise<string> {
		this.#directory ??= mkdtemp(join(tmpdir(), "notagent-lite-hooks-")).then((path) => realpath(path));
		return this.#directory;
	}

	#notice(message: string): void {
		this.#generation.events.emit({ type: "hook_message", level: "warning", message });
	}

	#input(event: ClaudeHookEvent, fields: Fields): Fields {
		const { session, cwd, model } = this.#generation;
		const effort = this.#effort;
		const switching = event === "PreModelSwitch" || event === "PostModelSwitch";
		return {
			session_id: session.getSessionId(),
			...(this.#promptId ? { prompt_id: this.#promptId } : {}),
			transcript_path: session.getSessionFile() ?? "",
			cwd,
			// Every tool call runs without a prompt unless a hook asks for one.
			permission_mode: "bypassPermissions",
			...(effort ? { effort: { level: effort } } : {}),
			...(model && !switching ? { model: model.id, context_window: { context_window_size: model.contextWindow } } : {}),
			hook_event_name: event,
			...fields,
		};
	}

	async #run(
		event: ClaudeHookEvent,
		fields: Fields,
		{ signal, ...options }: RunOptions = {},
	): Promise<ClaudeResult | undefined> {
		if (!this.has(event)) return undefined;
		const bounded = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		const result = await this.#dispatcher.dispatch({ event, input: this.#input(event, fields), ...options }, bounded);
		if (NOTICE_EVENTS.has(event))
			for (const { hook, reason } of result.blocks)
				this.#notice(`${event} hook failed: [${describeHandler(hook)}]: ${reason}`);
		return result;
	}

	/** Runs the hooks of an event whose answer nobody waits for. */
	#observe(event: ClaudeHookEvent, fields: Fields, options?: RunOptions): void {
		if (this.has(event)) this.#generation.detach(this.#run(event, fields, options));
	}

	/** Text for the model. It follows the current tool results, or goes with the next prompt. */
	#deliver(texts: readonly string[]): void {
		if (!texts.length) return;
		const { machine, deferred, nextTurn } = this.#generation;
		(machine.phase === "idle" ? nextTurn : deferred).push(hookContext(texts));
	}

	#background({ hook, context, wake, notices = [] }: BackgroundResult): void {
		if (this.#closed) return;
		for (const message of notices) this.#generation.events.emit({ type: "hook_message", level: "info", message });
		if (wake !== undefined) {
			const text = `${hook.event} hook feedback:\n[${describeHandler(hook)}]: ${wake}`;
			if (this.wake) this.#generation.detach(this.wake(hookContext([text])));
			else this.#deliver([text]);
			return;
		}
		if (hook.event === "SessionStart") {
			const text = context.join("\n");
			if (text === this.#asyncStart) return;
			this.#asyncStart = text;
		}
		this.#deliver(context.map((text) => `${hook.event} hook additional context: ${text}`));
	}

	#contextTexts(event: string, { context }: ClaudeResult): string[] {
		return context.map((text) => `${event} hook additional context: ${text}`);
	}

	async #callMcpTool(
		{ server, tool }: McpToolHandler,
		input: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<McpAnswer | undefined> {
		const { catalog } = this.#generation;
		const find = () =>
			catalog.getAll().find(({ name }) => {
				const definition = catalog.getDefinition(name);
				return definition?.mcpServer?.name === server && definition.label === `${server}/${tool}`;
			});
		// The servers connect before the first request.
		if (!find()) await this.#generation.prepareModelRequests(signal);
		const name = find()?.name;
		const callable = name === undefined ? undefined : catalog.getCallable(name);
		if (!callable) return undefined;
		const result = await callable.execute(`hook-${randomUUID()}`, input, signal);
		return { content: result.content, isError: result.isError === true };
	}

	// Session

	/** Starts the hooks of a new, resumed or replaced session. Prompts wait for them in {@link ready}. */
	start(source: string, launch: boolean, setup?: "init" | "maintenance"): void {
		this.#ready = this.#start(source, launch, setup).catch((error: unknown) => {
			if (!this.#closed) this.#generation.events.emit({ type: "observer_error", error });
		});
	}

	async #start(source: string, launch: boolean, setup?: "init" | "maintenance"): Promise<void> {
		if (setup) await this.#run("Setup", { trigger: setup }, { subjects: [setup] });
		await this.#sessionStart(source, launch);
		this.#instructionsLoaded();
		if (source === "resume") this.#restoredModel();
		await this.#refreshWatch();
	}

	async #sessionStart(source: string, launch: boolean, signal?: AbortSignal): Promise<ClaudeResult | undefined> {
		const generation = this.#generation;
		const title = generation.session.getSessionName();
		const resumed = source === "resume" || source === "fork" ? this.#resumeCost() : {};
		const result = await this.#run(
			"SessionStart",
			{ source, ...(title ? { session_title: title } : {}), ...resumed },
			{ subjects: [source], beforeMcp: launch, signal },
		);
		if (!result || this.#closed) return undefined;
		for (const { output } of result.runs) {
			const specific = output?.specific;
			if (specific?.sessionTitle && source !== "clear" && source !== "compact")
				await generation.setSessionName(specific.sessionTitle);
			if (specific?.watchPaths) this.#watchPaths = [...this.#watchPaths, ...this.#watchFiles(specific.watchPaths)];
			if (specific?.initialUserMessage) this.initialUserMessage = specific.initialUserMessage;
			if (specific?.reloadSkills) {
				await generation.resources.reload();
				generation.rebuildSystem();
			}
		}
		// After a compaction the caller commits the context itself.
		if (source !== "compact") {
			const texts = this.#contextTexts("SessionStart", result);
			if (texts.length) generation.nextTurn.push(hookContext(texts));
		}
		return result;
	}

	#resumeCost(): Fields {
		const generation = this.#generation;
		const branch = generation.session.getBranch();
		const last = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
		const entry = branch[last];
		if (entry?.type !== "message") return {};
		const seconds = Math.max(0, Math.round((Date.now() - entry.message.timestamp) / 1000));
		const tokens = measureContext(generation);
		const compacted = branch.slice(last + 1).some(({ type }) => type === "compaction");
		return {
			seconds_since_last_response: seconds,
			context_tokens: tokens,
			prompt_cache_likely_expired: compacted || seconds * 1000 > CACHE_LIFETIME_MS,
			estimated_cache_write_usd: cacheWriteCost(generation.model, tokens),
		};
	}

	#instructionsLoaded(): void {
		if (!this.has("InstructionsLoaded")) return;
		const { resources, dependencies } = this.#generation;
		const { agentDir } = dependencies;
		for (const { path } of resources.getContextFiles()) {
			const user = agentDir !== undefined && resolve(path).startsWith(resolve(agentDir));
			this.#observe(
				"InstructionsLoaded",
				{
					file_path: path,
					memory_type: user ? "User" : path.endsWith(".local.md") ? "Local" : "Project",
					load_reason: "session_start",
				},
				{ subjects: ["session_start"] },
			);
		}
	}

	/** Waits for the SessionStart hooks, and for a while for the last PostModelSwitch hooks. */
	async ready(signal?: AbortSignal): Promise<void> {
		await untilAborted(this.#ready, signal);
		if (!this.#modelContext) return;
		const limit = Promise.withResolvers<void>();
		const timer = setTimeout(limit.resolve, MODEL_CONTEXT_WAIT_MS);
		try {
			await untilAborted(Promise.race([this.#modelContext.settled, limit.promise]), signal);
		} finally {
			clearTimeout(timer);
		}
	}

	get heldConfigFiles(): string[] {
		return [...this.#configChanges.keys()];
	}

	/** A reload keeps what the hooks of this session set up. */
	inherit(previous: ClaudeHooks): void {
		this.#directory = previous.#directory;
		previous.#directory = undefined;
		this.#promptId = previous.#promptId;
		this.#watchPaths = previous.#watchPaths;
		for (const { path } of this.#generation.dependencies.claudeHooks?.files ?? [])
			if (previous.#configChanges.has(path)) this.#configChanges.set(path, Symbol());
		this.#dispatcher.inheritSkills(previous.#dispatcher);
		this.#generation.detach(this.#refreshWatch());
	}

	async end(reason: "quit" | Exclude<SessionStartEvent["reason"], "startup">): Promise<void> {
		if (reason === "reload") return;
		const value = { quit: "prompt_input_exit", new: "clear", resume: "resume", fork: "other" }[reason];
		await this.#run("SessionEnd", { reason: value }, { subjects: [value] });
	}

	/** Stops background hooks and the file watcher, and removes the environment file. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.cancelIdleNotice();
		for (const timer of this.#awayTimers) clearTimeout(timer);
		this.#watch.close();
		this.#lifetime.abort();
		await this.#dispatcher.close();
		const directory = await this.#directory?.catch(() => undefined);
		if (!directory) return;
		await rm(join(directory, "env.sh"), { force: true });
		// The conversation can name saved output, so a directory with such files stays.
		await rmdir(directory).catch(() => undefined);
	}

	/** What a shell command gets from the CLAUDE_ENV_FILE of earlier hooks. */
	async shellEnvironment(shell: "bash" | "powershell"): Promise<ShellEnvironment | undefined> {
		if (!this.#directory) return undefined;
		const content = await readFile(join(await this.#directory, "env.sh"), "utf8").catch(() => "");
		if (!content.trim()) return undefined;
		if (shell === "bash") return { script: content };
		const env = plainAssignments(content);
		if (!env) return undefined;
		const windows = process.platform === "win32";
		return { env: Object.fromEntries(Object.entries(env).filter(([, value]) => !windows || !/[\\/]/.test(value))) };
	}

	// Prompts

	/** Runs the hooks for a prompt. Throws when one blocks it. */
	async submitPrompt(
		{ typed, images, expansion }: { typed: string; images?: readonly { mimeType: string }[]; expansion?: Expansion },
		signal?: AbortSignal,
	): Promise<string[]> {
		this.#promptId = randomUUID();
		this.#turnId = randomUUID();
		const title = this.#generation.session.getSessionName();
		const texts: string[] = [];
		const run = async (event: "UserPromptSubmit" | "UserPromptExpansion", fields: Fields, subjects?: string[]) => {
			const result = await this.#run(event, fields, { signal, subjects });
			if (!result) return;
			signal?.throwIfAborted();
			const { blocks, stop, runs } = result;
			if (blocks.length || stop) {
				const reason = blocks.map((block) => block.reason).join("\n") || stop?.reason || "Prompt stopped by hook";
				const quiet = runs.some(({ output }) => output?.specific?.suppressOriginalPrompt);
				throw new Error(event === "UserPromptSubmit" && !quiet ? `${reason}\n\nOriginal prompt: ${typed}` : reason);
			}
			for (const { output } of runs)
				if (output?.specific?.sessionTitle) await this.#generation.setSessionName(output.specific.sessionTitle);
			texts.push(...this.#contextTexts(event, result));
		};
		await run("UserPromptSubmit", {
			prompt: typed,
			...(title ? { session_title: title } : {}),
			...(images?.length
				? { attachments: images.map(({ mimeType }) => ({ type: "image", media_type: mimeType })) }
				: {}),
		});
		if (expansion) {
			const { name, args, source, skill } = expansion;
			await run(
				"UserPromptExpansion",
				{
					expansion_type: "slash_command",
					command_name: name,
					command_args: args,
					command_source: source,
					prompt: typed,
				},
				[name],
			);
			if (skill) await this.#activateSkill(skill);
		}
		return texts;
	}

	async #activateSkill({ name, filePath, hooks }: Skill): Promise<void> {
		if (hooks === undefined) return;
		const parsed = skillHooks(name, filePath, hooks, this.#generation.cwd);
		for (const diagnostic of parsed.diagnostics)
			this.#generation.events.emit({ type: "hook_load_diagnostic", diagnostic });
		this.#dispatcher.activateSkill(filePath, parsed.hooks);
		if (parsed.hooks.some(({ event }) => event === "FileChanged")) await this.#refreshWatch();
	}

	// Tools

	#toolFields(toolCall: Pick<AgentToolCall, "id" | "name">, args: unknown): RunOptions & { fields: Fields } {
		const { name } = toolCall;
		const input = toClaudeInput(name, args, this.#generation.cwd);
		const server = name.startsWith("mcp__") ? this.#generation.catalog.getDefinition(name)?.mcpServer : undefined;
		return {
			fields: { tool_name: claudeToolName(name), tool_input: input, ...(server ? { mcp_server: server } : {}) },
			subjects: toolSubjects(name),
			call: { tool: name, input },
		};
	}

	/** Maps a changed input back and checks it. Returns undefined when the hook changed nothing. */
	#changedArguments(toolCall: AgentToolCall, args: unknown, updated: Readonly<Fields> | undefined): unknown {
		if (!updated) return undefined;
		const { name } = toolCall;
		if (isDeepStrictEqual(updated, toClaudeInput(name, args, this.#generation.cwd))) return undefined;
		const tool = this.#generation.catalog.getDefinition(name);
		if (!tool) return undefined;
		const mapped = fromClaudeInput(name, updated) as AgentToolCall["arguments"];
		return validateToolArguments(tool, { ...toolCall, arguments: mapped });
	}

	/** Ends the turn after the current tool calls. */
	#stopTurn(event: string, reason: string | undefined): void {
		this.#turnStopped = true;
		const text = `Execution stopped by ${event} hook${reason ? `: ${reason}` : ""}`;
		this.#notice(text);
		this.#deliver([text]);
	}

	/** Whether a hook ended the turn since the last call. */
	takeTurnStop(): boolean {
		const stopped = this.#turnStopped;
		this.#turnStopped = false;
		return stopped;
	}

	async preToolUse(
		toolCall: AgentToolCall,
		args: unknown,
		signal: AbortSignal,
	): Promise<{ deny?: string; ask?: string; args?: unknown } | undefined> {
		if (!this.has("PreToolUse")) return undefined;
		const { fields, ...options } = this.#toolFields(toolCall, args);
		const result = await this.#run("PreToolUse", { ...fields, tool_use_id: toolCall.id }, { ...options, signal });
		signal.throwIfAborted();
		if (!result) return undefined;
		const { blocks, permission, stop, updatedInput } = result;
		const label = `PreToolUse:${claudeToolName(toolCall.name)}`;
		if (stop) this.#stopTurn(label, stop.reason);
		const ends = blocks.find(({ endsTurn }) => endsTurn);
		if (ends && !stop) this.#stopTurn(label, ends.reason);
		this.#deliver(this.#contextTexts(label, result));
		const reasons = blocks.map((block) => `${block.label}: ${block.reason}`);
		if (permission?.decision === "deny")
			reasons.push(
				`${label} hook error: [${describeHandler(permission.hook)}]: ${permission.reason ?? "Denied by hook"}`,
			);
		if (reasons.length) return { deny: reasons.join("\n") };
		if (permission?.decision === "defer" && this.#mode !== "tui" && this.#mode !== "rpc") return { deny: NO_UI_DEFER };
		let changed: unknown;
		try {
			changed = this.#changedArguments(toolCall, args, updatedInput);
		} catch (error) {
			return { deny: `${label} hook returned an invalid updatedInput: ${errorText(error)}` };
		}
		return {
			...(changed === undefined ? {} : { args: changed }),
			...(permission?.decision === "ask"
				? { ask: `${originLabel(permission.hook)} ${permission.reason ?? `Approval needed: ${toolCall.name}`}` }
				: {}),
		};
	}

	/** Asks for a tool call that a hook wants confirmed: first the PermissionRequest hooks, then the user. */
	async requestPermission(
		toolCall: AgentToolCall,
		args: unknown,
		reason: string,
		signal: AbortSignal,
	): Promise<{ deny?: string; terminate?: boolean; args?: unknown }> {
		const { extensions, machine } = this.#generation;
		const { fields, ...options } = this.#toolFields(toolCall, args);
		const result = await this.#run("PermissionRequest", fields, { ...options, signal });
		signal.throwIfAborted();
		const failed = result?.blocks.find(({ hook }) =>
			result.runs.some((run) => run.hook === hook && run.failed === true),
		);
		if (failed) return { deny: `${failed.label}: ${failed.reason}` };
		if (result?.stop) this.#stopTurn("PermissionRequest", result.stop.reason);
		const decisions = result?.runs.flatMap(({ output }) => output?.specific?.decision ?? []) ?? [];
		const denied = decisions.find(({ behavior }) => behavior === "deny");
		if (denied) {
			if (denied.interrupt) {
				this.#interrupted = "permission_denied";
				machine.cancel();
			}
			return { deny: denied.message ?? "Permission denied by hook" };
		}
		if (decisions.length) {
			try {
				const updated = decisions.findLast(({ updatedInput }) => updatedInput)?.updatedInput;
				const changed = this.#changedArguments(toolCall, args, updated);
				return changed === undefined ? {} : { args: changed };
			} catch (error) {
				return { deny: `PermissionRequest hook returned an invalid updatedInput: ${errorText(error)}` };
			}
		}
		if (!extensions.hasUI()) return { deny: reason, terminate: true };
		const answered = this.#awayNotice("permission_prompt", `Permission needed to use ${claudeToolName(toolCall.name)}`);
		try {
			const approved = await awaitPolicy(
				() => extensions.getUIContext().confirm("Allow tool execution?", reason, { signal }),
				signal,
			);
			return approved ? {} : { deny: reason, terminate: true };
		} finally {
			answered();
		}
	}

	get elicitationPolicy(): ElicitationPolicy {
		return {
			canAnswer: () => this.has("Elicitation"),
			resolve: (request, ask, signal) => this.#elicit(request, ask, signal),
			completed: (server) =>
				this.#notify("elicitation_complete", `MCP server "${server}" finished the request in the browser`),
		};
	}

	async #elicit(
		request: ElicitationRequest,
		ask: (() => Promise<ElicitationAnswer>) | undefined,
		signal: AbortSignal,
	): Promise<ElicitationAnswer> {
		const { server, message, mode, url, id, schema } = request;
		const common = { mcp_server_name: server, mode, ...(id === undefined ? {} : { elicitation_id: id }) };
		const options = { subjects: [server], signal };
		const automatic = await this.#run(
			"Elicitation",
			{ ...common, message, ...(url ? { url } : {}), ...(schema ? { requested_schema: schema } : {}) },
			options,
		);
		let answer = elicitationAnswer(automatic);
		if (!answer && ask) {
			const answered = this.#awayNotice(
				mode === "url" ? "elicitation_url_dialog" : "elicitation_dialog",
				`MCP server "${server}" needs your input`,
			);
			try {
				answer = await ask();
			} finally {
				answered();
			}
			const { action, content } = answer;
			const reviewed = await this.#run(
				"ElicitationResult",
				{ ...common, action, ...(content ? { content } : {}) },
				options,
			);
			const changed = elicitationAnswer(reviewed);
			if (changed)
				answer = changed.action === "accept" ? { action: "accept", content: changed.content ?? content } : changed;
		}
		answer ??= { action: "cancel" };
		this.#notify("elicitation_response", `Answer sent to MCP server "${server}": ${answer.action}`);
		return answer;
	}

	/** Runs the hooks after a tool call. Returns new content when a hook replaced the output. */
	async postToolUse(
		toolCall: Pick<AgentToolCall, "id" | "name">,
		args: unknown,
		result: Result,
		durationMs: number | undefined,
		signal: AbortSignal,
	): Promise<{ content: Result["content"] } | undefined> {
		const { name, id } = toolCall;
		const { cwd, resources } = this.#generation;
		const isError = result.isError === true;
		this.#batchInputs.set(toolCall, args);
		if (!isError && name === "read") {
			// Reading its file is how the model invokes a skill.
			const path = toClaudeInput(name, args, cwd).file_path;
			const skill = resources.getSkills().skills.find((item) => item.hooks !== undefined && item.filePath === path);
			if (skill) await this.#activateSkill(skill);
		}
		const event = isError ? "PostToolUseFailure" : "PostToolUse";
		if (!this.has(event)) return undefined;
		const { fields, ...options } = this.#toolFields(toolCall, args);
		const outcome = isError
			? { error: failureText(name, result), is_interrupt: false }
			: { tool_response: toClaudeResponse(name, args, result, cwd) };
		const answer = await this.#run(
			event,
			{
				...fields,
				...outcome,
				tool_use_id: id,
				...(durationMs === undefined ? {} : { duration_ms: durationMs }),
			},
			{ ...options, signal },
		);
		if (!answer || signal.aborted) return undefined;
		const label = `${event}:${claudeToolName(name)}`;
		const { stop, blocks, runs } = answer;
		if (stop) this.#stopTurn(label, stop.reason);
		const ends = event === "PostToolUse" ? blocks.find(({ endsTurn }) => endsTurn) : undefined;
		if (ends && !stop) this.#stopTurn(label, ends.reason);
		this.#deliver([
			...blocks.filter((block) => block !== ends).map((block) => `${block.label}: ${block.reason}`),
			...this.#contextTexts(label, answer),
		]);
		if (isError) return undefined;
		const replaced = runs.flatMap(({ output }) => {
			const specific = output?.specific;
			const value =
				specific?.updatedToolOutput ?? (name.startsWith("mcp__") ? specific?.updatedMCPToolOutput : undefined);
			return value === undefined ? [] : [value];
		});
		if (!replaced.length) return undefined;
		const content = fromClaudeResponse(name, replaced.at(-1));
		if (!content)
			this.#notice(`${label} hook returned an updatedToolOutput that does not fit the tool; it was ignored`);
		return content && { content };
	}

	async postToolBatch(
		message: AgentMessage,
		results: readonly ToolResultMessage[],
		signal: AbortSignal,
	): Promise<void> {
		const executed = this.#batchInputs;
		this.#batchInputs = new WeakMap();
		if (!results.length || message.role !== "assistant" || !this.has("PostToolBatch")) return;
		const inputs = new Map<string, unknown>();
		for (const part of message.content)
			if (part.type === "toolCall") inputs.set(part.id, executed.get(part) ?? part.arguments);
		const answer = await this.#run(
			"PostToolBatch",
			{
				tool_calls: results.map(({ toolName, toolCallId, content }) => ({
					tool_name: claudeToolName(toolName),
					tool_input: toClaudeInput(toolName, inputs.get(toolCallId), this.#generation.cwd),
					tool_use_id: toolCallId,
					tool_response: toolResultContent(content),
				})),
			},
			{ signal },
		);
		if (!answer || signal.aborted) return;
		const { stop, blocks } = answer;
		const reason = blocks.map((block) => block.reason).join("\n") || stop?.reason;
		if (stop || blocks.length) this.#stopTurn("PostToolBatch", reason);
		this.#deliver(this.#contextTexts("PostToolBatch", answer));
	}

	// Turns

	/** Runs the Stop hooks of a finished turn. Returns true when the model has to go on. */
	async stop(messages: readonly AgentMessage[], continuations: number, signal: AbortSignal): Promise<boolean> {
		const answer = await this.#run(
			"Stop",
			{
				stop_hook_active: continuations > 0,
				last_assistant_message: contentText(lastAssistant(messages)?.content ?? [], "\n"),
				background_tasks: (this.#generation.shellTasks?.list(false, 100) ?? []).map(
					({ id, status, description, command }) => ({
						id,
						type: "shell",
						status,
						description: shorten(description),
						command: shorten(command),
					}),
				),
				session_crons: [],
			},
			{ signal },
		);
		if (!answer || signal.aborted) return false;
		const { stop, blocks } = answer;
		if (stop) {
			if (stop.reason) this.#notice(stop.reason);
			return false;
		}
		const texts = [
			...blocks.map(({ hook, reason }) => `Stop hook feedback:\n[${describeHandler(hook)}]: ${reason}`),
			...this.#contextTexts("Stop", answer),
		];
		if (!texts.length) return false;
		const cap = Number(process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) || STOP_BLOCK_CAP;
		if (continuations >= cap) {
			this.#notice(`Stop hooks continued the turn ${cap} times in a row. The turn ends now.`);
			return false;
		}
		const { events } = this.#generation;
		for (const { reason } of blocks)
			events.emit({ type: "hook_message", level: "info", message: reason, label: "Stop hook" });
		await this.#generation.commit(hookContext(texts), { signal, announce: true });
		return true;
	}

	/** Reports how a turn ended when it did not end in the ordinary way, and starts the idle timer. */
	settled(aborted: boolean, outcome: RunOutcome | undefined): void {
		const cause = this.#interrupted;
		this.#interrupted = undefined;
		this.#turnStopped = false;
		if (this.#closed || !this.#generation.acceptActions) return;
		if (aborted) {
			const source = cause ? "system" : "user";
			this.#observe(
				"Interrupt",
				{
					source,
					reason: cause ?? "stop",
					...(source === "user" ? { via: this.#mode === "tui" ? "terminal" : "client" } : {}),
				},
				{ subjects: [source] },
			);
		} else if (outcome?.status === "error" || outcome?.status === "failed") {
			const text =
				outcome.status === "error"
					? (outcome.message.errorMessage ?? "Provider request failed")
					: errorText(outcome.error);
			const error = stopFailureKind(text);
			this.#observe(
				"StopFailure",
				{ error, error_details: text, last_assistant_message: `API Error: ${text}` },
				{ subjects: [error] },
			);
		}
		if (this.#mode !== "tui" || aborted || !this.has("Notification")) return;
		this.cancelIdleNotice();
		this.#idle = setTimeout(
			() => this.#notify("idle_prompt", "notagent-lite is waiting for your input"),
			IDLE_NOTICE_MS,
		);
		this.#idle.unref();
	}

	/** Sends a notification when the user does not type while a dialog waits. Returns a function that ends the wait. */
	#awayNotice(type: string, message: string): () => void {
		const timer = setTimeout(() => {
			this.#awayTimers.delete(timer);
			this.#notify(type, message);
		}, AWAY_NOTICE_MS);
		this.#awayTimers.add(timer);
		return () => {
			clearTimeout(timer);
			this.#awayTimers.delete(timer);
		};
	}

	/** The user typed something. */
	userInput(): void {
		this.cancelIdleNotice();
		for (const timer of this.#awayTimers) timer.refresh();
	}

	/** The user is active, or a turn starts. */
	cancelIdleNotice(): void {
		clearTimeout(this.#idle);
		this.#idle = undefined;
	}

	#notify(type: string, message: string): void {
		this.#observe("Notification", { message, notification_type: type }, { subjects: [type] });
	}

	/** The text to show for the next lines of an assistant message. */
	async displayText(messageId: string, index: number, final: boolean, delta: string): Promise<string> {
		const result = await this.#run("MessageDisplay", {
			turn_id: this.#turnId,
			message_id: messageId,
			index,
			final,
			delta,
		});
		return (
			result?.runs.findLast(({ output }) => output?.specific?.displayContent !== undefined)?.output?.specific
				?.displayContent ?? delta
		);
	}

	/** Without a terminal interface the hooks get each message once, when it is complete. */
	messageCompleted(message: AgentMessage): void {
		if (this.#mode === "tui" || message.role !== "assistant" || !this.has("MessageDisplay")) return;
		const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (!text) return;
		const shown = this.displayText(randomUUID(), 0, true, text);
		this.#displayed.set(message, shown);
		this.#generation.detach(shown);
	}

	displayed(message: AgentMessage): Promise<string> | undefined {
		return this.#displayed.get(message);
	}

	// Compaction

	async preCompact(
		reason: "manual" | "threshold" | "overflow",
		instructions: string | undefined,
		signal: AbortSignal,
	): Promise<{ blocked: boolean; instructions?: string }> {
		const trigger = reason === "manual" ? "manual" : "auto";
		const result = await this.#run(
			"PreCompact",
			{ trigger, custom_instructions: (trigger === "manual" && instructions) || null },
			{ subjects: [trigger], signal },
		);
		if (!result) return { blocked: false, instructions };
		if (result.blocks.length) {
			for (const block of result.blocks) this.#notice(`Compaction blocked by hook: ${block.reason}`);
			return { blocked: true };
		}
		const added = result.texts.map((text) =>
			text.length > MAX_INSTRUCTIONS ? `${text.slice(0, MAX_INSTRUCTIONS)}\n[Hook output truncated]` : text,
		);
		return { blocked: false, instructions: [instructions, ...added].filter(Boolean).join("\n\n") || undefined };
	}

	async compacted(reason: "manual" | "threshold" | "overflow", summary: string, signal: AbortSignal): Promise<void> {
		const trigger = reason === "manual" ? "manual" : "auto";
		await this.#run("PostCompact", { trigger, compact_summary: summary }, { subjects: [trigger], signal });
		const result = await this.#sessionStart("compact", false, signal);
		const texts = result ? this.#contextTexts("SessionStart", result) : [];
		if (texts.length && !signal.aborted) await this.#generation.commit(hookContext(texts), { signal, announce: true });
	}

	// Models

	#switchFields(from: Model<string> | undefined, to: Model<string>): Fields {
		const generation = this.#generation;
		const last = lastAssistant(generation.project().messages);
		const tokens = last ? measureContext(generation) : 0;
		return {
			from_model: from?.id ?? "",
			to_model: to.id,
			context_tokens: tokens,
			prompt_cache_warm: last !== undefined && Date.now() - last.timestamp < CACHE_LIFETIME_MS,
			cache_ttl: "5m",
			estimated_cache_write_usd: cacheWriteCost(to, tokens),
			pricing: "catalog",
		};
	}

	/** Throws when a hook refuses the switch. */
	async preModelSwitch(to: Model<string>, source: ModelSwitchSource): Promise<void> {
		const { model: from, extensions } = this.#generation;
		if (!this.has("PreModelSwitch") || (from?.id === to.id && from.provider === to.provider)) return;
		const result = await this.#run(
			"PreModelSwitch",
			{ ...this.#switchFields(from, to), requested_model: to.id, source },
			{ subjects: [to.id] },
		);
		if (!result) return;
		const { blocks, permission, runs } = result;
		const late = runs.find(({ timedOut }) => timedOut);
		const reasons = blocks.map(({ reason }) => reason);
		if (late && !reasons.length) reasons.push(late.message ?? "timed out");
		if (permission?.decision === "deny") reasons.push(permission.reason ?? "Denied by hook");
		if (reasons.length) throw new Error(`A PreModelSwitch hook blocked the switch to ${to.id}: ${reasons.join("\n")}`);
		if (permission?.decision !== "ask") return;
		const reason = permission.reason ?? `Switch to ${to.id}?`;
		const approved =
			this.#mode === "tui" &&
			source !== "sdk" &&
			extensions.hasUI() &&
			(await extensions.getUIContext().confirm("Switch model?", reason));
		if (!approved) throw new Error(`The switch to ${to.id} was not confirmed: ${reason}`);
	}

	postModelSwitch(from: Model<string> | undefined, to: Model<string>, source: ModelSwitchSource | "resume"): void {
		if (!this.has("PostModelSwitch") || (from?.id === to.id && from.provider === to.provider)) return;
		const { nextTurn } = this.#generation;
		// Only the output for the last switch counts.
		const stale = this.#modelContext?.message;
		if (stale && nextTurn.includes(stale)) nextTurn.splice(nextTurn.indexOf(stale), 1);
		const current: ModelContext = { settled: Promise.resolve() };
		this.#modelContext = current;
		current.settled = this.#run(
			"PostModelSwitch",
			{ ...this.#switchFields(from, to), requested_model: to.id, source },
			{ subjects: [to.id] },
		).then((result) => {
			const texts = result ? this.#contextTexts("PostModelSwitch", result) : [];
			if (!texts.length || this.#modelContext !== current) return;
			current.message = hookContext(texts);
			nextTurn.push(current.message);
		});
		this.#generation.detach(current.settled);
	}

	#restoredModel(): void {
		const { settings, models, model } = this.#generation;
		const provider = settings.getDefaultProvider();
		const id = settings.getDefaultModel();
		const configured = provider && id ? models.getModel(provider, id) : undefined;
		if (model && configured) this.postModelSwitch(configured, model, "resume");
	}

	// Files

	#watchFiles(paths: readonly string[]): string[] {
		return paths.map((path) => (isAbsolute(path) ? path : resolve(this.#generation.cwd, path)));
	}

	async #refreshWatch(): Promise<void> {
		if (this.#closed) return;
		const files = this.#generation.dependencies.claudeHooks?.files ?? [];
		await this.#watch.set([
			...files.map(({ path }) => path),
			...(this.has("FileChanged") ? [...this.#dispatcher.watchedFiles(), ...this.#watchPaths] : []),
		]);
	}

	async #fileChanged(path: string, kind: FileChangeKind): Promise<void> {
		const { dependencies } = this.#generation;
		const config = dependencies.claudeHooks?.files.find((file) => file.path === path);
		if (config) {
			const change = Symbol();
			this.#configChanges.set(path, change);
			const result = await this.#run(
				"ConfigChange",
				{ source: config.source, file_path: path },
				{ subjects: [config.source] },
			);
			if (this.#configChanges.get(path) !== change || this.#closed) return;
			if (!result?.blocks.length && !result?.cancelled) await this.#reloadConfig(path, change);
		}
		const watched = this.#dispatcher.watchedFiles().includes(path) || this.#watchPaths.includes(path);
		if (!watched) return;
		const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
		const result = await this.#run("FileChanged", { file_path: path, event: kind }, { subjects: [name] });
		const updates = result?.runs.flatMap(({ output }) => output?.specific?.watchPaths ?? []) ?? [];
		if (result?.runs.some(({ output }) => output?.specific?.watchPaths)) {
			this.#watchPaths = this.#watchFiles(updates);
			await this.#refreshWatch();
		}
	}

	async #reloadConfig(path: string, change: symbol): Promise<void> {
		const { dependencies, settings, cwd, events } = this.#generation;
		const { agentDir, projectTrusted } = dependencies;
		if (!agentDir || this.#closed) return;
		const { config, diagnostics } = await loadConfiguredClaudeHooks({
			agentDir,
			cwd,
			projectTrusted: projectTrusted ?? settings.isProjectTrusted(),
			settings,
		});
		if (this.#configChanges.get(path) !== change || this.#closed) return;
		this.#configChanges.delete(path);
		for (const diagnostic of new Set([...diagnostics, ...(config.loadErrors ?? [])]))
			events.emit({ type: "hook_load_diagnostic", diagnostic });
		// Other files may have changed on disk before their own ConfigChange event has even arrived.
		const previous = dependencies.claudeHooks;
		const keep = previous?.files.map((file) => file.path).filter((other) => other !== path);
		dependencies.claudeHooks = recoverClaudeHooks(config, previous, keep);
		this.#dispatcher.reconfigure(dependencies.claudeHooks);
		await this.#refreshWatch();
	}
}

/** A typed command that became a prompt. */
export interface Expansion {
	name: string;
	args: string;
	source: string;
	skill?: Skill;
}

function cacheWriteCost(model: Model<string> | undefined, tokens: number): number {
	return Math.round(((model?.cost.cacheWrite || model?.cost.input || 0) * tokens) / 100) / 10_000;
}

function failureText(name: string, { content, structuredContent }: Result): string {
	const text = contentText(content, "\n");
	if (name !== "bash" && name !== "powershell") return text;
	if (typeof structuredContent !== "object" || structuredContent === null || !("exit_code" in structuredContent))
		return text;
	const output = "output" in structuredContent ? structuredContent.output : text;
	return `Exit code ${structuredContent.exit_code}\n${output}`;
}

async function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return work;
	signal.throwIfAborted();
	const aborted = Promise.withResolvers<never>();
	const stop = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", stop, { once: true });
	try {
		await Promise.race([work, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
