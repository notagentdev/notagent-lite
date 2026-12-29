import { mkdir, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
	captureCommand,
	describeHandler,
	type HandlerPorts,
	runHandler,
	type StartedCommand,
	startCommand,
	timeoutMs,
} from "./handlers.ts";
import { matches } from "./match.ts";
import { parseAsyncOutput, safeTerminalSequence } from "./output.ts";
import { matchesCondition } from "./tools.ts";
import type {
	ClaudeHook,
	ClaudeHookConfig,
	ClaudeHookEvent,
	ClaudeHookRun,
	CommandHandler,
	PermissionDecision,
} from "./types.ts";

const MAX_JUDGES = 12;
const TEXT_LIMIT = 10_000;
const PREVIEW_LENGTH = 2_000;
const SESSION_END_MS = 1_500;
const SESSION_END_MAX_MS = 60_000;
const CONDITIONAL_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"PreToolUse",
	"PostToolUse",
	"PostToolUseFailure",
	"PermissionRequest",
	"PermissionDenied",
	"PreSkillShellCommand",
]);
/** Plain stdout of these events is context for the model. */
const CONTEXT_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"UserPromptSubmit",
	"UserPromptExpansion",
	"SessionStart",
	"PostModelSwitch",
]);

export interface ClaudeInvocation {
	event: ClaudeHookEvent;
	/** The names that matchers see. */
	subjects?: readonly string[];
	/** The whole hook input. */
	input: Readonly<Record<string, unknown>>;
	/** The tool call that `if` rules check, under our own tool name. */
	call?: { tool: string; input: Record<string, unknown> };
	/** MCP servers are not connected yet. */
	beforeMcp?: boolean;
	/** The canonical model name is unknown, so every hook runs. */
	matchAll?: boolean;
}

/** A blocking message with the hook that sent it. */
export interface ClaudeBlock {
	reason: string;
	label: string;
	hook: ClaudeHook;
	endsTurn: boolean;
}

export interface ClaudeResult {
	runs: readonly ClaudeHookRun[];
	cancelled: boolean;
	blocks: readonly ClaudeBlock[];
	/** `continue: false`. */
	stop?: { reason?: string };
	/** Text for the model, each entry from one hook. */
	context: readonly string[];
	permission?: { decision: PermissionDecision; reason?: string; hook: ClaudeHook };
	updatedInput?: Readonly<Record<string, unknown>>;
	/** Plain stdout of successful runs. */
	texts: readonly string[];
}

export interface BackgroundResult {
	hook: ClaudeHook;
	/** Text for the next turn. */
	context: readonly string[];
	/** Exit code 2 of an `asyncRewake` hook. */
	wake?: string;
	/** What the user sees about it. */
	notices?: readonly string[];
}

export interface ClaudeDispatcherOptions extends HandlerPorts {
	hooks: readonly ClaudeHook[];
	cwd: string;
	/** The process ends after the turn, so `asyncRewake` hooks run like ordinary hooks. */
	singleRun?: boolean;
	/** A directory for output that is too long for the conversation. */
	outputDir: () => Promise<string>;
	onBackground: (result: BackgroundResult) => void;
	/** Reports a run that failed without blocking, and one whose block the event cannot use. */
	onFailure: (run: ClaudeHookRun, label: string) => void;
	onSystemMessage: (message: string, label: string) => void;
	onTerminalSequence: (sequence: string) => void;
	onStatus: (message: string | undefined) => void;
}

const DECISIONS: readonly PermissionDecision[] = ["deny", "defer", "ask", "allow"];

/** Events whose output is discarded, apart from `terminalSequence`. */
const SILENT_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"Setup",
	"InstructionsLoaded",
	"StopFailure",
	"Interrupt",
	"SessionEnd",
	"MessageDisplay",
	"ConfigChange",
	"PreCompact",
	"PostCompact",
	"Elicitation",
	"ElicitationResult",
]);
/** Events that ignore the exit code and stderr. */
const IGNORED_EXIT_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"Setup",
	"InstructionsLoaded",
	"StopFailure",
	"Interrupt",
	"Notification",
	"MessageDisplay",
]);

/** Runs the hooks in Claude Code format of one session. */
export class ClaudeHookDispatcher {
	readonly #options: ClaudeDispatcherOptions;
	#hooks: readonly ClaudeHook[];
	#config: HandlerPorts["config"];
	#skillHooks: ClaudeHook[] = [];
	readonly #skills = new Set<string>();
	readonly #pendingOnce = new Set<ClaudeHook>();
	readonly #background = new Map<AbortController, Promise<void>>();
	readonly #judges: (() => void)[] = [];
	#judging = 0;
	#outputs = 0;

	constructor(options: ClaudeDispatcherOptions) {
		this.#options = options;
		this.#hooks = options.hooks;
		this.#config = options.config;
	}

	/** The active hooks: none while `disableAllHooks` is set. */
	get hooks(): readonly ClaudeHook[] {
		return this.disabled ? [] : [...this.#hooks, ...this.#skillHooks];
	}

	get disabled(): boolean {
		return this.#config.disabled === true;
	}

	/** Takes over the hooks of changed settings files. Hooks of invoked skills stay. */
	reconfigure(config: ClaudeHookConfig): void {
		this.#hooks = config.hooks;
		this.#config = config;
	}

	/** Registers the hooks of a skill until the session ends. */
	activateSkill(source: string, hooks: readonly ClaudeHook[]): void {
		if (this.#skills.has(source)) return;
		this.#skills.add(source);
		this.#skillHooks.push(...hooks);
	}

	/** Takes over the skills of the dispatcher that this one replaces. */
	inheritSkills(previous: ClaudeHookDispatcher): void {
		for (const source of previous.#skills) this.#skills.add(source);
		this.#skillHooks.push(...previous.#skillHooks);
	}

	has(event: ClaudeHookEvent): boolean {
		return this.hooks.some((hook) => hook.event === event);
	}

	#filePaths({ event, matcher }: ClaudeHook): string[] {
		if (event !== "FileChanged" || !matcher) return [];
		return matcher
			.split("|")
			.filter(Boolean)
			.map((name) => (isAbsolute(name) ? name : resolve(this.#options.cwd, name)));
	}

	/** Files that the FileChanged matchers name. */
	watchedFiles(): string[] {
		return this.hooks.flatMap((hook) => this.#filePaths(hook));
	}

	#select({ event, subjects = [], call, beforeMcp, matchAll, input }: ClaudeInvocation): ClaudeHook[] {
		const seen = new Set<string>();
		return this.hooks.filter((hook) => {
			const { handler, origin } = hook;
			if (hook.event !== event || this.#pendingOnce.has(hook)) return false;
			if (!matchAll && !matches(event, hook.matcher, subjects)) {
				// A literal path can include directories or characters special to regular expressions.
				if (
					event !== "FileChanged" ||
					typeof input.file_path !== "string" ||
					!this.#filePaths(hook).includes(input.file_path)
				)
					return false;
			}
			if (handler.type === "mcp_tool" && beforeMcp) return false;
			if (handler.if !== undefined) {
				if (!CONDITIONAL_EVENTS.has(event) || !call) return false;
				if (!matchesCondition(handler.if, call.tool, call.input, this.#options.cwd, origin.anchor)) return false;
			}
			if (origin.kind !== "settings") return true;
			// The same handler in several settings files runs once.
			const key = JSON.stringify(Object.entries(handler).sort(([a], [b]) => (a < b ? -1 : 1)));
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}

	/** Runs every matching hook at the same time and merges what they answered. */
	async dispatch(invocation: ClaudeInvocation, signal: AbortSignal): Promise<ClaudeResult> {
		const { event } = invocation;
		const hooks = this.#select(invocation);
		if (!hooks.length) return { runs: [], cancelled: signal.aborted, blocks: [], context: [], texts: [] };
		const input = JSON.stringify(invocation.input);
		const label = event + (CONDITIONAL_EVENTS.has(event) ? `:${invocation.subjects?.[0] ?? ""}` : "");
		const status = hooks.find(({ handler }) => handler.statusMessage)?.handler.statusMessage;
		const budget = event === "SessionEnd" ? AbortSignal.timeout(sessionEndBudget(hooks, this.#options.env)) : undefined;
		const bounded = budget ? AbortSignal.any([signal, budget]) : signal;
		const once = hooks.filter((hook) => hook.origin.kind === "skill" && hook.handler.once);
		for (const hook of once) this.#pendingOnce.add(hook);
		let runs: ClaudeHookRun[];
		try {
			if (status) this.#options.onStatus(status);
			runs = await Promise.all(hooks.map((hook) => this.#run(hook, input, bounded)));
			for (const { hook, status: result } of runs) {
				if (this.#pendingOnce.has(hook) && result === "success")
					this.#skillHooks = this.#skillHooks.filter((registered) => registered !== hook);
			}
		} finally {
			for (const hook of once) this.#pendingOnce.delete(hook);
			if (status) this.#options.onStatus(undefined);
		}
		return this.#merge(event, label, runs, signal.aborted);
	}

	async #run(hook: ClaudeHook, input: string, signal: AbortSignal): Promise<ClaudeHookRun> {
		const { handler, event } = hook;
		const { cwd } = this.#options;
		const background = handler.type === "command" && (handler.asyncRewake ? !this.#options.singleRun : handler.async);
		if (background && event !== "Interrupt") {
			await this.#detach({ ...hook, handler }, input);
			return { hook, status: "success" };
		}
		const ports = { ...this.#options, config: this.#config };
		if (handler.type !== "prompt" && handler.type !== "agent") return runHandler(hook, input, cwd, ports, signal);
		if (this.#judging >= MAX_JUDGES) await new Promise<void>((next) => this.#judges.push(next));
		else this.#judging++;
		try {
			return await runHandler(hook, input, cwd, ports, signal);
		} finally {
			const next = this.#judges.shift();
			if (next) next();
			else this.#judging--;
		}
	}

	/** Starts a background hook and returns when its process runs. */
	async #detach(hook: ClaudeHook & { handler: CommandHandler }, input: string): Promise<void> {
		const controller = new AbortController();
		const { handler } = hook;
		const ports = { ...this.#options, config: this.#config };
		let started: StartedCommand;
		try {
			const deadline = handler.asyncRewake ? timeoutMs(hook) : undefined;
			started = await startCommand(hook, input, this.#options.cwd, ports, controller.signal, deadline);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#options.onFailure({ hook, status: "error", message }, hook.event);
			return;
		}
		const work = captureCommand(started)
			.then(async ({ outcome, stdout, stderr }) => {
				if (outcome.kind !== "exited") return;
				if (outcome.code === 2 && handler.asyncRewake) {
					const wake = stderr.trim() || stdout.trim();
					if (!wake) return;
					const output = parseAsyncOutput(stdout, hook.event);
					const notices = [output?.rewakeSummary ?? handler.rewakeSummary, output?.systemMessage];
					this.#options.onBackground({
						hook,
						context: [],
						wake: [handler.rewakeMessage, await this.#bounded(wake)].filter(Boolean).join("\n"),
						notices: notices.filter((notice) => !!notice).map(String),
					});
					return;
				}
				const output = parseAsyncOutput(stdout, hook.event);
				const texts = [output?.specific?.additionalContext, output?.systemMessage].filter((text) => !!text);
				if (!texts.length) return;
				const context = await Promise.all(texts.map((text) => this.#bounded(text ?? "")));
				this.#options.onBackground({ hook, context });
			})
			.finally(() => this.#background.delete(controller));
		this.#background.set(controller, work);
	}

	/** Stops the background hooks. */
	async close(): Promise<void> {
		const running = [...this.#background];
		for (const [controller] of running) controller.abort();
		await Promise.allSettled(running.map(([, work]) => work));
	}

	/** Long text goes to a file, and the conversation gets the path and the beginning. */
	async #bounded(text: string): Promise<string> {
		if (text.length <= TEXT_LIMIT) return text;
		const preview = text.slice(0, PREVIEW_LENGTH);
		try {
			const dir = await this.#options.outputDir();
			await mkdir(dir, { recursive: true });
			// A reload reuses the session directory. Earlier paths remain part of the journal.
			let file: string;
			for (;;) {
				file = join(dir, `hook-output-${++this.#outputs}.txt`);
				try {
					await writeFile(file, text, { mode: 0o600, flag: "wx" });
					break;
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
				}
			}
			return `Hook output is too long (${text.length} characters). Full output saved to: ${file}\n\nPreview:\n${preview}`;
		} catch (error) {
			return `Hook output is too long (${text.length} characters) and could not be saved: ${String(error)}\n\nPreview:\n${preview}`;
		}
	}

	async #merge(
		event: ClaudeHookEvent,
		label: string,
		runs: readonly ClaudeHookRun[],
		cancelled: boolean,
	): Promise<ClaudeResult> {
		const { onFailure, onSystemMessage, onTerminalSequence } = this.#options;
		const blocks: ClaudeBlock[] = [];
		const context: string[] = [];
		const texts: string[] = [];
		let stop: ClaudeResult["stop"];
		let permission: ClaudeResult["permission"];
		let updatedInput: ClaudeResult["updatedInput"];
		for (const run of runs) {
			const { hook, status, output, text, message } = run;
			const sequence = safeTerminalSequence(output?.terminalSequence);
			if (sequence) onTerminalSequence(sequence);
			if (status === "cancelled") continue;
			if (status === "error" && !IGNORED_EXIT_EVENTS.has(event)) onFailure(run, label);
			const { specific } = output ?? {};
			if (output?.systemMessage && !SILENT_EVENTS.has(event))
				onSystemMessage(await this.#bounded(output.systemMessage), label);
			if (status === "blocked") {
				blocks.push({
					reason: message ?? "Blocked by hook",
					label: hookLabel(label, hook),
					hook,
					endsTurn: run.endsTurn === true,
				});
			} else if (output?.decision === "block") {
				blocks.push({
					reason: output.reason ?? "Blocked by hook",
					label: hookLabel(label, hook),
					hook,
					endsTurn: false,
				});
			}
			if (output?.continue === false) stop ??= { reason: output.stopReason };
			if (specific?.additionalContext) context.push(await this.#bounded(specific.additionalContext));
			if (text !== undefined) {
				texts.push(text);
				if (CONTEXT_EVENTS.has(event)) context.push(await this.#bounded(text));
			}
			if (status === "blocked") continue;
			const decision =
				specific?.permissionDecision ??
				(event === "PreToolUse" && output?.decision === "approve" ? ("allow" as const) : undefined);
			if (decision && (!permission || DECISIONS.indexOf(decision) < DECISIONS.indexOf(permission.decision)))
				permission = { decision, reason: specific?.permissionDecisionReason ?? output?.reason, hook };
			if (specific?.updatedInput && decision !== "defer") updatedInput = specific.updatedInput;
		}
		return {
			runs,
			cancelled,
			blocks,
			context,
			texts,
			...(stop ? { stop } : {}),
			...(permission ? { permission } : {}),
			...(updatedInput ? { updatedInput } : {}),
		};
	}
}

function hookLabel(label: string, hook: ClaudeHook): string {
	return `${label} hook error: [${describeHandler(hook)}]`;
}

/** Where a hook comes from, as a permission prompt shows it. */
export function originLabel({ origin }: ClaudeHook): string {
	return origin.kind === "plugin" ? `[plugin:${origin.name ?? basename(origin.source)}]` : `[${origin.kind}]`;
}

function sessionEndBudget(hooks: readonly ClaudeHook[], env: NodeJS.ProcessEnv = process.env): number {
	const explicit = Number(env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS);
	if (Number.isFinite(explicit) && explicit > 0) return Math.min(Math.ceil(explicit), 2_147_483_647);
	const longest = Math.max(
		0,
		...hooks.map((hook) => (hook.origin.kind === "plugin" || hook.handler.timeout === undefined ? 0 : timeoutMs(hook))),
	);
	return Math.min(Math.max(SESSION_END_MS, longest), SESSION_END_MAX_MS);
}
