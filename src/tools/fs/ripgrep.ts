import { basename } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { execFileCaptured, type ProcessOutcome, spawnOwned } from "../../process/index.ts";
import { GREP_MAX_LINE_LENGTH } from "../output/index.ts";
import type { GrepToolInput } from "../types.ts";
import type { GrepLine } from "./grep-lines.ts";
import { checkAbort, slashPath } from "./paths.ts";
import { pathGlob } from "./walk.ts";

const MAX_STDERR_BYTES = 8192;
const MAX_PATH_BYTES = 64 * 1024;
const MAX_ROW_BYTES = GREP_MAX_LINE_LENGTH * 4 + 32;
let cachedProbe: { path: string | undefined; result: Promise<boolean> } | undefined;

export async function hasRipgrep(signal?: AbortSignal): Promise<boolean> {
	checkAbort(signal);
	const path = process.env.PATH;
	if (!cachedProbe || cachedProbe.path !== path) {
		const result = execFileCaptured("rg", ["--version"], {
			cwd: process.cwd(),
			timeoutMs: 3000,
			drainMs: 250,
			maxBytes: 4096,
		}).then(({ outcome, stdout }) => outcome.kind === "exited" && outcome.code === 0 && stdout.startsWith("ripgrep "));
		cachedProbe = { path, result };
	}
	if (!signal) return cachedProbe.result;
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(new Error("Operation aborted"));
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([cachedProbe.result, cancelled.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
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
				path = value;
				field = "row";
			} else {
				field = "path";
				const row = /^(\d+)([:-])([\s\S]*)$/.exec(value);
				if (!row || row[3] === undefined) throw new Error("Ripgrep returned an invalid search record");
				yield { path, number: Number(row[1]), match: row[2] === ":", text: row[3] };
			}
		}
	}
	if (field !== "path" || length > 0) throw new Error("Ripgrep returned an incomplete search record");
}

function checkOutcome(outcome: ProcessOutcome, stderr: string): void {
	if (outcome.kind === "exited" && (outcome.code === 0 || outcome.code === 1)) return;
	if (outcome.kind === "spawn-error")
		throw new Error(`Failed to run ripgrep: ${outcome.error.message}`, { cause: outcome.error });
	if (outcome.kind === "aborted") throw new Error("Operation aborted");
	if (stderr) throw new Error(stderr);
	const reason =
		outcome.kind === "exited"
			? `exited with code ${outcome.code}`
			: outcome.kind === "signaled"
				? `terminated with ${outcome.signal}`
				: "timed out";
	throw new Error(`ripgrep ${reason}`);
}

export async function* grepWithRipgrep(
	root: string,
	cwd: string,
	directory: boolean,
	input: GrepToolInput,
	context: number,
	signal?: AbortSignal,
): AsyncGenerator<GrepLine> {
	const args = [
		"--no-config",
		"--null",
		"--line-number",
		"--with-filename",
		"--color=never",
		"--no-heading",
		"--no-context-separator",
		"--hidden",
		"--sort=path",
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
	if (context) args.push("--context", String(context));
	args.push("--", input.pattern, directory ? "." : root);
	const matcher = input.glob && directory ? pathGlob(input.glob, false, true) : undefined;
	checkAbort(signal);
	const child = spawnOwned("rg", args, { cwd: directory ? root : cwd, signal, timeoutMs: 60_000 });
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
		if (complete || outcome.kind !== "aborted") checkOutcome(outcome, errorText);
	}
}
