import { randomUUID } from "node:crypto";
import { constants as osConstants } from "node:os";
import type { OwnedProcess, ProcessOutcome, ShellRunner } from "../../process/index.ts";
import { consumeOutput, type OutputAccumulator, truncateTail } from "../output/index.ts";

export const DEFAULT_SHELL_TIMEOUT = 600;
export const MAX_FOREGROUND_TIMEOUT = 3_600;
export const MAX_BACKGROUND_TIMEOUT = 86_400;
const OUTPUT_PREVIEW_BYTES = 32 * 1024;

export type TaskStatus = "running" | "completed" | "failed" | "timed_out" | "killed";
export interface ShellTask {
	id: string;
	command: string;
	description: string;
	status: TaskStatus;
	startedAt: number;
	endedAt?: number;
	pid?: number;
	exitCode?: number;
	stopReason?: string;
	cleanupError?: string;
	/** Processes that the command left running were stopped when it ended. */
	descendantsStopped?: boolean;
}
export interface ShellTaskOutput {
	preview: string;
	truncated: boolean;
	totalBytes: number;
	path?: string;
	error?: string;
}
export interface ShellTaskSnapshot {
	task: ShellTask;
	output: ShellTaskOutput;
}

type ReleaseReason = "started" | "detached" | "deadline";
export type DetachedShell = { kind: "detached"; reason: ReleaseReason; task: ShellTask; output: ShellTaskOutput };
type Release = DetachedShell | { kind: "foreground"; outcome: ProcessOutcome };

interface ShellTaskSpec {
	backend: ShellRunner;
	shell: { command: string; cwd: string; env: NodeJS.ProcessEnv };
	command: string;
	description: string;
	background: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	output: OutputAccumulator;
	onOutput: () => void;
}

interface ActiveTask {
	task: ShellTask;
	spec: ShellTaskSpec;
	controller: AbortController;
	release: PromiseWithResolvers<Release>;
	done: PromiseWithResolvers<void>;
	detached: boolean;
	settling: boolean;
	child?: OwnedProcess;
	stop?: { status: "timed_out" | "killed"; reason?: string; silent: boolean };
	timer?: NodeJS.Timeout;
	foregroundAbort: () => void;
}

function snapshotOutput(output: OutputAccumulator): ShellTaskOutput {
	const { content, truncation, fullOutputFile } = output.snapshot();
	const tail = truncateTail(content, { maxBytes: OUTPUT_PREVIEW_BYTES });
	return {
		preview: tail.content,
		truncated: truncation.truncated || tail.truncated,
		totalBytes: output.totalOutputBytes,
		...(fullOutputFile?.kind === "saved" ? { path: fullOutputFile.path } : {}),
		...(fullOutputFile?.error ? { error: fullOutputFile.error } : {}),
	};
}

export function shellExitCode(outcome: Extract<ProcessOutcome, { kind: "exited" | "signaled" }>): number {
	return outcome.kind === "exited" ? outcome.code : 128 + (osConstants.signals[outcome.signal] ?? 0);
}

/** Owns shell tool processes and the single foreground release and terminal transition for each. */
export class ShellTaskManager {
	private readonly active = new Map<string, ActiveTask>();
	private readonly finished = new Map<string, ShellTaskSnapshot>();
	private readonly onComplete: (result: ShellTaskSnapshot) => void;
	private readonly onChange: () => void;
	private closed = false;

	constructor(onComplete: (result: ShellTaskSnapshot) => void, onChange: () => void) {
		this.onComplete = onComplete;
		this.onChange = onChange;
	}

	get runningCount(): number {
		let count = 0;
		for (const work of this.active.values()) if (work.detached) count++;
		return count;
	}

	run(spec: ShellTaskSpec): Promise<Release> {
		if (spec.signal?.aborted) throw new Error("aborted");
		if (this.closed) throw new Error("Shell tasks are unavailable during session shutdown");
		const work: ActiveTask = {
			task: {
				id: randomUUID(),
				command: spec.command,
				description: spec.description,
				status: "running",
				startedAt: Date.now(),
			},
			spec,
			controller: new AbortController(),
			release: Promise.withResolvers(),
			done: Promise.withResolvers(),
			detached: false,
			settling: false,
			foregroundAbort: () => this.stopWork(work, { status: "killed", silent: true }),
		};
		this.active.set(work.task.id, work);
		if (spec.background) this.detach(work, "started");
		else {
			spec.signal?.addEventListener("abort", work.foregroundAbort, { once: true });
			work.timer = setTimeout(() => this.detach(work, "deadline"), spec.timeoutMs ?? DEFAULT_SHELL_TIMEOUT * 1000);
		}
		void this.execute(work).then((outcome) => this.settle(work, outcome));
		return work.release.promise;
	}

	detachForeground(): boolean {
		let changed = false;
		for (const work of this.active.values()) {
			if (this.detach(work, "detached")) changed = true;
		}
		return changed;
	}

	/** Running tasks and, with `all`, the finished ones after them, the newest first. */
	list(all: boolean): ShellTask[] {
		const running = [...this.active.values()]
			.filter(({ detached }) => detached)
			.map(({ task, child }) => ({ ...task, pid: child?.pid }));
		const finished = all ? [...this.finished.values()].map(({ task }) => ({ ...task })).reverse() : [];
		return [...running, ...finished];
	}

	get(id: string): ShellTaskSnapshot | undefined {
		const work = this.active.get(id);
		if (work?.detached)
			return {
				task: { ...work.task, pid: work.child?.pid },
				output: snapshotOutput(work.spec.output),
			};
		return this.finished.get(id);
	}

	async stop(id: string, reason: string): Promise<{ result: ShellTaskSnapshot; alreadyFinished: boolean } | undefined> {
		const work = this.active.get(id);
		if (!work?.detached) {
			const result = this.finished.get(id);
			return result ? { result, alreadyFinished: true } : undefined;
		}
		const stopped = this.stopWork(work, { status: "killed", reason, silent: true });
		await work.done.promise;
		const result = this.finished.get(id);
		return result ? { result, alreadyFinished: !stopped } : undefined;
	}

	async close(): Promise<string[]> {
		this.closed = true;
		const active = [...this.active.values()];
		for (const work of active) this.stopWork(work, { status: "killed", silent: true });
		await Promise.all(active.map((work) => work.done.promise));
		return active.flatMap(({ task }) => (task.cleanupError ? [task.cleanupError] : []));
	}

	private detach(work: ActiveTask, reason: ReleaseReason): boolean {
		if (work.detached || work.settling || work.stop || this.closed) return false;
		work.detached = true;
		work.spec.signal?.removeEventListener("abort", work.foregroundAbort);
		clearTimeout(work.timer);
		const deadline = reason === "started" ? work.spec.timeoutMs : DEFAULT_SHELL_TIMEOUT * 1000;
		if (deadline !== undefined) {
			work.timer = setTimeout(() => this.stopWork(work, { status: "timed_out", silent: false }), deadline);
		}
		const task = { ...work.task };
		void work.spec.output.saveFullOutput().then(() => {
			work.release.resolve({ kind: "detached", reason, task, output: snapshotOutput(work.spec.output) });
		});
		this.onChange();
		return true;
	}

	private stopWork(work: ActiveTask, stop: NonNullable<ActiveTask["stop"]>): boolean {
		if (work.settling || work.stop) return false;
		work.stop = stop;
		clearTimeout(work.timer);
		work.controller.abort();
		return true;
	}

	private async execute(work: ActiveTask): Promise<ProcessOutcome> {
		const { spec, controller } = work;
		let outcome: ProcessOutcome;
		try {
			const child = await spec.backend.run(spec.shell.command, {
				cwd: spec.shell.cwd,
				env: spec.shell.env,
				signal: controller.signal,
				afterDrain: "terminate",
				ownTreeUntilExit: true,
			});
			work.child = child;
			const consumed = consumeOutput(child, (chunk, stream) => {
				const write = spec.output.append(chunk, stream);
				if (!work.detached) spec.onOutput();
				return write;
			}).catch(async (error: unknown) => {
				await child.kill();
				throw error;
			});
			const [settled, output] = await Promise.allSettled([child.done, consumed]);
			if (settled.status === "rejected") throw settled.reason;
			if (output.status === "rejected" && settled.value.kind !== "spawn-error") throw output.reason;
			outcome = settled.value;
		} catch (error) {
			outcome = { kind: "spawn-error", error: error instanceof Error ? error : new Error(String(error)) };
		}
		work.settling = true;
		clearTimeout(work.timer);
		work.spec.signal?.removeEventListener("abort", work.foregroundAbort);
		await spec.output.finish();
		return outcome;
	}

	private settle(work: ActiveTask, outcome: ProcessOutcome): void {
		const { task } = work;
		task.pid = work.child?.pid;
		task.endedAt = Date.now();
		if (outcome.kind === "exited" || outcome.kind === "signaled") task.exitCode = shellExitCode(outcome);
		task.status = work.stop?.status ?? (task.exitCode === 0 ? "completed" : "failed");
		task.stopReason = work.stop?.reason ?? (outcome.kind === "spawn-error" ? outcome.error.message : undefined);
		if (outcome.kind !== "spawn-error") {
			task.cleanupError =
				outcome.terminationError?.message ??
				(outcome.descendantsMayBeRunning ? "Descendant processes may still be running." : undefined);
			if (outcome.descendantsStopped) task.descendantsStopped = true;
		}
		this.active.delete(task.id);
		if (work.detached) {
			const result = { task, output: snapshotOutput(work.spec.output) };
			this.finished.set(task.id, result);
			work.done.resolve();
			this.onChange();
			if (!this.closed && !work.stop?.silent) this.onComplete(result);
		} else {
			work.release.resolve({ kind: "foreground", outcome });
			work.done.resolve();
		}
	}
}
