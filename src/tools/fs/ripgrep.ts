import { access, constants } from "node:fs/promises";
import { basename, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
	execFileCaptured,
	type ProcessHost,
	type ProcessOutcome,
	processHost,
	spawnOwned,
} from "../../process/index.ts";
import { GREP_MAX_LINE_LENGTH } from "../output/index.ts";
import type { GrepToolInput } from "../types.ts";
import { type GrepLine, namesCarriageReturn } from "./grep-lines.ts";
import { checkAbort, hasCode, slashPath } from "./paths.ts";
import { pathGlob } from "./walk.ts";

const MAX_STDERR_BYTES = 8192;
const MAX_PATH_BYTES = 64 * 1024;
const MAX_ROW_BYTES = GREP_MAX_LINE_LENGTH * 4 + 32;
/** The line that ripgrep prints between the records after a file with a NUL byte. */
const BINARY_NOTICE =
	/^[^\0]*?: (?:WARNING: stopped searching binary file after match|binary file matches) \(found "[^\n]*" byte around offset \d+\)\n/;
const PROBE_TIMEOUT_MS = 3000;
const PROBE_DRAIN_MS = 250;
const PROBE_MAX_BYTES = 4096;

/** An absolute ripgrep executable path, or the sentinel `"none"`. */
export type SearchBackend = string;

export interface SearchDiscoveryOptions {
	cwd?: string;
	signal?: AbortSignal;
	host?: ProcessHost;
}

/** Resolve once during session startup and pass the selection to the tool factories. */
export async function resolveSearchBackend({
	cwd = process.cwd(),
	signal,
	host = processHost,
}: SearchDiscoveryOptions = {}): Promise<SearchBackend> {
	signal?.throwIfAborted();
	const windows = host.platform === "win32";
	const paths = windows ? win32 : posix;
	const env = { ...host.env };
	const path = windows ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] : env.PATH;
	const name = windows ? "rg.exe" : "rg";
	const deadline = performance.now() + PROBE_TIMEOUT_MS;
	for (const directory of (path ?? (windows ? "" : "/usr/bin:/bin")).split(paths.delimiter)) {
		if (windows && !directory) continue;
		const timeoutMs = deadline - performance.now();
		if (timeoutMs <= 0) break;
		const executable = paths.resolve(cwd, directory.replace(/^"(.*)"$/, "$1"), name);
		const { outcome, stdout, truncated } = await execFileCaptured(
			executable,
			["--version"],
			{ cwd, env, signal, timeoutMs, drainMs: PROBE_DRAIN_MS, afterDrain: "terminate", maxBytes: PROBE_MAX_BYTES },
			host,
		);
		signal?.throwIfAborted();
		if (
			outcome.kind === "exited" &&
			outcome.code === 0 &&
			outcome.drained &&
			!truncated &&
			stdout.startsWith("ripgrep ")
		) {
			return executable;
		}
		if (outcome.kind !== "spawn-error" || !["ENOENT", "ENOTDIR", "EACCES"].some((code) => hasCode(outcome.error, code)))
			break;
	}
	return "none";
}

async function stderrText(stream: NodeJS.ReadableStream) {
	const decoder = new StringDecoder("utf8");
	let remaining = MAX_STDERR_BYTES;
	let clipped = false;
	let text = "";
	for await (const chunk of stream) {
		if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary ripgrep stderr");
		clipped ||= chunk.length > remaining;
		const accepted = chunk.subarray(0, remaining);
		remaining -= accepted.length;
		text += decoder.write(accepted);
	}
	return clipped ? `${text.trimEnd()}…` : (text + decoder.end()).trim();
}

async function* records(stdout: NodeJS.ReadableStream, signal?: AbortSignal): AsyncGenerator<GrepLine> {
	let field: "path" | "row" = "path";
	let length = 0;
	let parts: Buffer[] = [];
	let path = "";
	if (!(stdout instanceof Readable)) throw new TypeError("Expected readable ripgrep stdout");
	for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
		checkAbort(signal);
		if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary ripgrep stdout");
		for (let cursor = 0; cursor < chunk.length; ) {
			const separator = chunk.indexOf(field === "path" ? 0 : 10, cursor);
			const end = separator < 0 ? chunk.length : separator;
			const max = field === "path" ? MAX_PATH_BYTES : MAX_ROW_BYTES;
			const part = chunk.subarray(cursor, Math.min(end, cursor + max - length));
			if (part.length) parts.push(part);
			length += part.length;
			if (field === "path" && end - cursor > part.length) throw new Error("Ripgrep returned an oversized file path");
			if (separator < 0) break;
			const value = Buffer.concat(parts, length).toString("utf8");
			parts = [];
			length = 0;
			cursor = separator + 1;
			if (field === "path") {
				path = value.replace(BINARY_NOTICE, "");
				field = "row";
			} else {
				field = "path";
				const row = /^(\d+)([:-])([\s\S]*)$/.exec(value);
				if (!row || row[3] === undefined) throw new Error("Ripgrep returned an invalid search record");
				yield { path, number: Number(row[1]), match: row[2] === ":", text: row[3] };
			}
		}
	}
	const rest = Buffer.concat(parts, length).toString("utf8");
	if (field !== "path" || rest.replace(BINARY_NOTICE, ""))
		throw new Error("Ripgrep returned an incomplete search record");
}

function checkOutcome(outcome: ProcessOutcome, stderr: string): void {
	if (outcome.kind === "exited" && (outcome.code === 0 || outcome.code === 1)) return;
	if (outcome.kind === "spawn-error")
		throw new Error(`Failed to run ripgrep: ${outcome.error.message}`, { cause: outcome.error });
	if (outcome.kind === "aborted") throw new Error("Operation aborted");
	if (stderr) {
		if (/regex parse error:|error parsing regex|compiled regex exceeds size limit/i.test(stderr)) {
			throw new Error(`Invalid Rust regular expression (ripgrep): ${stderr}`);
		}
		throw new Error(stderr);
	}
	const reason =
		outcome.kind === "exited"
			? `exited with code ${outcome.code}`
			: outcome.kind === "signaled"
				? `terminated with ${outcome.signal}`
				: "timed out";
	throw new Error(`ripgrep ${reason}`);
}

export async function* grepWithRipgrep(
	executable: string,
	root: string,
	cwd: string,
	directory: boolean,
	input: GrepToolInput,
	context: number,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
	onSkip?: () => void,
): AsyncGenerator<GrepLine> {
	if (input.pattern.includes("\0")) {
		throw new Error("Invalid ripgrep pattern (Rust regex engine): NUL bytes cannot be passed in a search pattern.");
	}
	const args = [
		"--no-config",
		"--no-messages",
		"--null",
		"--line-number",
		"--with-filename",
		"--color=never",
		"--no-heading",
		"--no-context-separator",
		"--hidden",
		"--threads=1",
		"--no-require-git",
		"--no-ignore-global",
		"--no-ignore-exclude",
		"--no-ignore-dot",
		"--glob",
		"!.git",
	];
	if (process.platform === "win32") args.push("--ignore-file-case-insensitive");
	if (input.ignoreCase) args.push("--ignore-case");
	if (input.literal) args.push("--fixed-strings");
	// With this option ripgrep refuses a pattern that contains a CR.
	if (!namesCarriageReturn(input.pattern)) args.push("--crlf");
	if (context) args.push("--context", String(context));
	args.push("--", input.pattern, directory ? "." : root);
	const matcher = input.glob && directory ? pathGlob(input.glob, false, true) : undefined;
	await access(root, directory ? constants.R_OK | constants.X_OK : constants.R_OK);
	checkAbort(signal);
	const child = spawnOwned(executable, args, { cwd: directory ? root : cwd, env, signal, timeoutMs: 60_000 });
	const stderr = stderrText(child.stderr);
	// The pipe may fail before stdout completes. Observe its rejection immediately.
	void stderr.catch(() => child.done);
	let complete = false;
	try {
		for await (const row of records(child.stdout, signal)) {
			const path = directory ? slashPath(row.path).replace(/^\.\//, "") : basename(root);
			if (!matcher || matcher(path)) yield { ...row, path };
		}
		complete = true;
	} finally {
		if (!complete && !signal?.aborted) {
			if (child.stdout instanceof Readable) child.stdout.resume();
			// An rg that has already finished can still be draining buffered records.
			const outcome = await Promise.race([child.done, delay(25, undefined, { ref: false })]);
			if (!outcome) await child.kill();
		}
		const outcome = await child.done;
		checkAbort(signal);
		const errorText = await stderr;
		if (outcome.kind === "exited" && outcome.code === 2 && !errorText) {
			// Without messages, ripgrep reports paths it could not read with the exit code alone.
			onSkip?.();
		} else if (complete || outcome.kind !== "aborted") checkOutcome(outcome, errorText);
	}
}
