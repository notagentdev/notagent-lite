import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { ImageContent } from "@earendil-works/pi-ai";
import { expandHome } from "../config/index.ts";
import type { InitialMessages } from "../modes/index.ts";
import type { Args } from "./args.ts";

const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/**
 * Reads stdin to its end. With `silence`, a pipe without any data in that time counts as empty: a program that starts
 * this one often leaves the pipe open and never writes to it.
 */
export async function readPipedStdin(
	stdin: Readable,
	signal?: AbortSignal,
	silence?: { milliseconds: number; report: () => void },
): Promise<string> {
	signal?.throwIfAborted();
	const chunks: Buffer[] = [];
	let bytes = 0;
	return new Promise((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;
		const cleanup = () => {
			clearTimeout(timer);
			stdin.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: unknown) => {
			stdin.pause();
			cleanup();
			reject(error);
		};
		const onData = (chunk: unknown) => {
			clearTimeout(timer);
			if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
				fail(new Error("Piped stdin must contain text or bytes."));
				return;
			}
			const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += data.length;
			if (bytes > MAX_STDIN_BYTES) fail(new Error(`Piped stdin exceeds ${MAX_STDIN_BYTES} bytes.`));
			else chunks.push(data);
		};
		const onEnd = () => {
			cleanup();
			resolve(Buffer.concat(chunks, bytes).toString("utf8"));
		};
		const onError = (error: Error) => fail(new Error(`Could not read piped stdin: ${error.message}`, { cause: error }));
		const onClose = () => fail(new Error("Piped stdin closed before EOF."));
		const onAbort = () => fail(signal?.reason);
		if (stdin.errored) return onError(stdin.errored);
		if (stdin.readableEnded) return onEnd();
		if (stdin.destroyed) return onClose();
		signal?.addEventListener("abort", onAbort, { once: true });
		if (silence)
			timer = setTimeout(() => {
				cleanup();
				// The pipe can still break later, which no longer matters.
				stdin.pause().on("error", () => undefined);
				silence.report();
				resolve("");
			}, silence.milliseconds);
		stdin.on("error", onError).on("close", onClose).on("end", onEnd).on("data", onData);
	});
}

export async function prepareInitialMessage(
	args: Pick<Args, "messages" | "fileArgs">,
	cwd: string,
	stdinText = "",
	resizeImages = true,
	signal?: AbortSignal,
): Promise<InitialMessages> {
	const parts = stdinText.length ? [stdinText] : [];
	const images: ImageContent[] = [];
	let remaining = MAX_ATTACHMENT_BYTES;
	for (const filename of args.fileArgs) {
		signal?.throwIfAborted();
		const path = resolve(cwd, expandHome(filename));
		try {
			const { readAttachment } = await import("../tools/index.ts");
			const data = await readAttachment(path, remaining, { resize: resizeImages }, signal);
			remaining -= data.size;
			if (data.image) images.push(data.image);
			else
				parts.push(
					`<file name="${filename.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}">\n${data.text}\n</file>`,
				);
		} catch (error) {
			throw new Error(`Could not read @${filename}: ${error instanceof Error ? error.message : String(error)}`, {
				cause: error,
			});
		}
	}
	const [first, ...messages] = args.messages;
	if (first !== undefined) parts.push(first);
	return {
		initialMessage: parts.length || images.length ? parts.join("\n\n") : undefined,
		initialImages: images.length ? images : undefined,
		messages,
	};
}
