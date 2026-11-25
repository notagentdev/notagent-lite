import type { ShellBackend } from "../tools/index.ts";
import { matcherNames } from "./load.ts";
import { type HookIdentity, hookStdin } from "./payload.ts";
import { HookRunner, type HookRunResult } from "./runner.ts";
import type { HookDeclaration, HookDispatchResult, HookEvent, HookInvocation, HookRunDiagnostic } from "./types.ts";

export interface HookDispatcherOptions extends HookIdentity {
	/** Load these declarations using the same workspace cwd as this dispatcher. */
	hooks: readonly HookDeclaration[];
	/** Workspace shell backend configured without a command prefix. */
	backend: ShellBackend;
}

type Verdict =
	| { decision: "abstain" }
	| { decision: "allow" | "ask"; reason?: string }
	| { decision: "deny"; reason: string };

function firstLine(text: string): string | undefined {
	return text.trim().split("\n", 1)[0]?.trim() || undefined;
}

function describeOutcome(hook: HookDeclaration, { outcome }: HookRunResult): string {
	if (outcome.kind === "timeout") return `timed out after ${hook.timeout_ms}ms`;
	return `exited with ${outcome.kind === "exited" ? outcome.code : "no status"}`;
}

function refusalReason(hook: HookDeclaration, run: HookRunResult): string {
	if (run.output.kind === "structured" && run.output.reason) return run.output.reason;
	const text = firstLine(run.stderr.text) ?? (run.output.kind === "plain" ? firstLine(run.output.text) : undefined);
	return `${text ?? `Hook ${describeOutcome(hook, run)}`} (hook: ${hook.command})`;
}

function readVerdict(hook: HookDeclaration, run: HookRunResult): Verdict {
	const { outcome, output } = run;
	if (output.kind === "invalid") {
		return { decision: "deny", reason: `Hook produced ${output.error} (hook: ${hook.command})` };
	}
	if (outcome.kind === "timeout" || (outcome.kind === "exited" && outcome.code === 2)) {
		return { decision: "deny", reason: refusalReason(hook, run) };
	}
	if (output.kind !== "structured" || !output.decision) return { decision: "abstain" };
	if (output.decision === "deny") return { decision: "deny", reason: refusalReason(hook, run) };
	if (output.decision === "ask" && hook.event === "UserPromptSubmit") {
		return { decision: "deny", reason: "UserPromptSubmit hooks cannot request confirmation" };
	}
	return { decision: output.decision, reason: output.reason };
}

function reportRun(
	hook: HookDeclaration,
	run: HookRunResult,
	blocking: boolean,
	cancelled: boolean,
	diagnostics: HookRunDiagnostic[],
) {
	const { event, source, command } = hook;
	const { outcome, output } = run;
	function warn(kind: HookRunDiagnostic["kind"], message: string) {
		diagnostics.push({ kind, level: "warning", event, source, command, message });
	}

	if (outcome.kind !== "spawn-error" && outcome.terminationError) {
		warn("pipe-cleanup", `${event} hook cleanup failed: ${outcome.terminationError.message} (${command})`);
	} else if (run.pipeCleanup) warn("pipe-cleanup", `${event} hook required output pipe cleanup (${command})`);
	if (cancelled) return;
	if (output.kind === "invalid") {
		warn("fault", `${event} hook produced ${output.error} (${command})`);
	} else if (outcome.kind !== "exited" || (outcome.code !== 0 && !(blocking && outcome.code === 2))) {
		const detail = firstLine(run.stderr.text) ?? firstLine(run.stdout.text);
		warn("fault", `${event} hook ${describeOutcome(hook, run)}${detail ? `: ${detail}` : ""} (${command})`);
	}
	if (!blocking && output.kind === "structured" && output.decision) {
		warn("ignored-decision", `Hook event ${event} does not support decisions; decision ignored`);
	}
}

function selectHook(hook: HookDeclaration, invocation: HookInvocation): boolean {
	if (hook.event !== invocation.event) return false;
	if (hook.matcher === undefined) return true;
	if (!("tool_name" in invocation) || typeof invocation.tool_name !== "string") return false;
	return matcherNames(hook.matcher).some((name) => name === "*" || name === invocation.tool_name);
}

function promptContext(run: HookRunResult): string | undefined {
	if (run.outcome.kind !== "exited" || run.outcome.code !== 0) return undefined;
	if (run.output.kind === "plain") return run.output.text;
	if (run.output.kind === "structured") return run.output.context;
	return undefined;
}

export class HookDispatcher {
	readonly #identity: HookIdentity;
	readonly #hooks: readonly HookDeclaration[];
	readonly #runner: HookRunner;

	constructor({ hooks, backend, ...identity }: HookDispatcherOptions) {
		this.#identity = identity;
		this.#hooks = hooks.slice();
		this.#runner = new HookRunner(backend);
	}

	/** Pass the run signal for run-scoped events and a session lifetime for session events. */
	dispatch<E extends HookEvent>(
		invocation: HookInvocation<E> & { event: E },
		signal?: AbortSignal,
	): Promise<HookDispatchResult<E>>;
	async dispatch(invocation: HookInvocation, signal?: AbortSignal): Promise<HookDispatchResult> {
		const diagnostics: HookRunDiagnostic[] = [];
		if (signal?.aborted) return { status: "cancelled", diagnostics };

		const { event } = invocation;
		const blocking = event === "PreToolUse" || event === "UserPromptSubmit";
		const hooks = this.#hooks.filter((hook) => selectHook(hook, invocation));
		const stdin = hooks.length ? hookStdin(this.#identity, invocation) : "";
		let verdict: Exclude<Verdict, { decision: "deny" }> = { decision: "abstain" };
		const context: string[] = [];

		for (const [index, hook] of hooks.entries()) {
			const run = await this.#runner.run(hook, this.#identity.cwd, stdin, signal);
			const cancelled = signal?.aborted || run.outcome.kind === "aborted";
			reportRun(hook, run, blocking, cancelled, diagnostics);
			if (cancelled) return { status: "cancelled", diagnostics };
			if (!blocking) continue;

			const next = readVerdict(hook, run);
			if (next.decision === "deny") return { status: "completed", ...next, diagnostics };
			if (verdict.decision !== "ask" && next.decision !== "abstain") verdict = next;
			if (event === "UserPromptSubmit") {
				const text = promptContext(run);
				if (text)
					context.push(`<hook_result event="UserPromptSubmit" declaration="${index + 1}">\n${text}\n</hook_result>`);
			}
		}

		const completed = { status: "completed", diagnostics } as const;
		if (event === "PreToolUse") return { ...completed, ...verdict };
		if (event === "UserPromptSubmit") {
			// The wrappers are model-facing text and must remain opaque to the session host.
			return {
				...completed,
				...verdict,
				...(context.length ? { context: `<hook_context>\n${context.join("\n\n")}\n</hook_context>` } : {}),
			};
		}
		return completed;
	}
}
