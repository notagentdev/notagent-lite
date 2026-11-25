import { constants as bufferConstants } from "node:buffer";
import { constants } from "node:os";
import { captureOwned, type ProcessHost, processHost, spawnOwned } from "../process/index.ts";
import type { ExecOptions, ExecResult } from "./types.ts";

export async function execExtensionCommand(
	cwd: string,
	command: string,
	args: string[],
	options?: ExecOptions,
	host: ProcessHost = processHost,
): Promise<ExecResult> {
	const maxBytes = options?.maxBuffer ?? Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
	if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > bufferConstants.MAX_STRING_LENGTH) {
		throw new RangeError("Invalid capture byte limit");
	}
	const child = spawnOwned(
		command,
		args,
		{
			cwd: options?.cwd ?? cwd,
			signal: options?.signal,
			timeoutMs: options?.timeout && options.timeout > 0 ? options.timeout : undefined,
		},
		host,
	);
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
	let detail = outcome.kind === "spawn-error" ? stderr || outcome.error.message : stderr;
	if (
		host.platform === "win32" &&
		outcome.kind === "spawn-error" &&
		"code" in outcome.error &&
		(outcome.error.code === "ENOENT" || (outcome.error.code === "EINVAL" && /\.(cmd|bat)$/i.test(command)))
	) {
		detail +=
			"\nWindows command shims (.cmd/.bat) need a shell. Use the shell backend, a direct .exe, or invoke the .js entry with Node.";
	}
	return {
		stdout,
		stderr: detail,
		code: truncated && code === 0 ? 1 : code,
		killed: killedForOutput || outcome.kind === "aborted" || outcome.kind === "timeout",
		truncated,
	};
}
