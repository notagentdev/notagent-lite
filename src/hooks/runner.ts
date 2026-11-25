import type { ProcessOutcome } from "../process/index.ts";
import type { ShellBackend } from "../tools/shell/index.ts";
import { HOOK_OUTPUT_LIMIT, type HookOutput, parseHookOutput, truncateText } from "./output.ts";
import type { HookDeclaration } from "./types.ts";

const CAPTURE_BYTES = 16_000;
const PIPE_DRAIN_MS = 2_000;

interface StreamCapture {
	text: string;
	truncated: boolean;
}

export interface HookRunResult {
	outcome: ProcessOutcome;
	stdout: StreamCapture;
	stderr: StreamCapture;
	output: HookOutput;
	pipeCleanup: boolean;
	durationMs: number;
}

function capture(stream: NodeJS.ReadableStream) {
	const buffer = Buffer.allocUnsafe(CAPTURE_BYTES);
	let length = 0;
	let overflow = false;
	function onData(chunk: Buffer) {
		const accepted = Math.min(chunk.length, buffer.length - length);
		if (accepted) {
			chunk.copy(buffer, length, 0, accepted);
			length += accepted;
		}
		if (accepted < chunk.length) overflow = true;
	}
	stream.on("data", onData);
	return {
		finish(): StreamCapture {
			stream.off("data", onData);
			const decoded = buffer.toString("utf8", 0, length);
			return {
				text: truncateText(decoded, HOOK_OUTPUT_LIMIT),
				truncated: overflow || decoded.length > HOOK_OUTPUT_LIMIT,
			};
		},
	};
}

export class HookRunner {
	readonly #backend: ShellBackend;

	constructor(backend: ShellBackend) {
		this.#backend = backend;
	}

	/**
	 * Structured stdout must fit within 4,000 UTF-16 units and 16,000 UTF-8 bytes.
	 * Output is parsed after capture limits have been applied.
	 */
	async run(hook: HookDeclaration, cwd: string, stdin: string, signal?: AbortSignal): Promise<HookRunResult> {
		const started = performance.now();
		let outcome: ProcessOutcome = { kind: "aborted" };
		let stdout: StreamCapture = { text: "", truncated: false };
		let stderr: StreamCapture = { text: "", truncated: false };
		if (!signal?.aborted) {
			try {
				const child = this.#backend.run(hook.command, {
					cwd,
					stdin,
					signal,
					timeoutMs: hook.timeout_ms,
					drainMs: PIPE_DRAIN_MS,
					afterDrain: "terminate",
				});
				const out = capture(child.stdout);
				const err = capture(child.stderr);
				outcome = await child.done;
				stdout = out.finish();
				stderr = err.finish();
			} catch (error) {
				outcome = { kind: "spawn-error", error: error instanceof Error ? error : new Error(String(error)) };
			}
		}
		if (outcome.kind === "spawn-error" && !stderr.text) {
			const detail = outcome.error.message;
			stderr = { text: truncateText(detail, HOOK_OUTPUT_LIMIT), truncated: detail.length > HOOK_OUTPUT_LIMIT };
		}
		return {
			outcome,
			stdout,
			stderr,
			pipeCleanup: (outcome.kind === "exited" || outcome.kind === "signaled") && !outcome.drained,
			output: parseHookOutput(stdout.text),
			durationMs: performance.now() - started,
		};
	}
}
