import { constants as bufferConstants } from "node:buffer";
import { constants } from "node:os";
import { captureOwned, spawnOwned } from "../process/index.ts";
import type { ExecOptions, ExecResult } from "./types.ts";

export async function execExtensionCommand(
	cwd: string,
	command: string,
	args: string[],
	options?: ExecOptions,
): Promise<ExecResult> {
	const maxBytes = options?.maxBuffer ?? Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
	if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > bufferConstants.MAX_STRING_LENGTH) {
		throw new RangeError("Invalid capture byte limit");
	}
	const child = spawnOwned(command, args, {
		cwd: options?.cwd ?? cwd,
		signal: options?.signal,
		timeoutMs: options?.timeout && options.timeout > 0 ? options.timeout : undefined,
	});
	let bytes = 0;
	let killedForOutput = false;
	const count = (chunk: Buffer) => {
		bytes += chunk.length;
		if (bytes <= maxBytes || killedForOutput) return;
		killedForOutput = true;
		// OwnedProcess.done carries a termination failure to the result below.
		void child.kill().catch(() => child.done);
	};
	child.stdout.on("data", count);
	child.stderr.on("data", count);
	const { stdout, stderr, truncated, outcome } = await captureOwned(child, maxBytes);
	const code =
		outcome.kind === "exited"
			? outcome.code
			: outcome.kind === "signaled"
				? 128 + constants.signals[outcome.signal]
				: outcome.kind === "spawn-error"
					? 1
					: 143;
	return {
		stdout,
		stderr: outcome.kind === "spawn-error" ? stderr || outcome.error.message : stderr,
		code: truncated && code === 0 ? 1 : code,
		killed: killedForOutput || outcome.kind === "aborted" || outcome.kind === "timeout",
		truncated,
	};
}
