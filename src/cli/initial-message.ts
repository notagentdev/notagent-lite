import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { ImageContent } from "@earendil-works/pi-ai";
import { expandHome } from "../config/index.ts";
import type { Args } from "./args.ts";

const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
export interface InitialMessages {
	initialMessage?: string;
	initialImages?: ImageContent[];
	messages: string[];
}

export async function readPipedStdin(stdin: Readable, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const chunks: Buffer[] = [];
	let bytes = 0;
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			stdin.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: unknown) => {
			stdin.pause();
			cleanup();
			reject(error);
		};
		const onData = (chunk: unknown) => {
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
		stdin.on("error", onError).on("close", onClose).on("end", onEnd).on("data", onData);
	});
}

export async function readAttachment(path: string, limit: number, signal?: AbortSignal) {
	const data = await readAttachmentBytes(path, limit, signal);
	const { detectImage } = await import("../tools/fs/image.ts");
	const mimeType = detectImage(data);
	if (mimeType) {
		const image: ImageContent = { type: "image", mimeType, data: data.toString("base64") };
		return { size: data.length, image };
	}
	const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
	if (text.includes("\0")) throw new Error("Unsupported binary attachment");
	return { size: data.length, text };
}

async function readAttachmentBytes(path: string, remaining: number, signal?: AbortSignal): Promise<Buffer> {
	const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("expected a regular file");
		if (stat.size > remaining) throw new Error(`attachments exceed the configured byte limit`);
		const chunks: Buffer[] = [];
		for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
			remaining -= chunk.length;
			if (remaining < 0) throw new Error(`attachments exceed the configured byte limit`);
			chunks.push(chunk);
		}
		return Buffer.concat(chunks);
	} finally {
		await file.close();
	}
}

export async function prepareInitialMessage(
	args: Pick<Args, "messages" | "fileArgs">,
	cwd: string,
	stdinText = "",
	signal?: AbortSignal,
): Promise<InitialMessages> {
	const parts = stdinText.length ? [stdinText] : [];
	const images: ImageContent[] = [];
	let remaining = MAX_ATTACHMENT_BYTES;
	for (const filename of args.fileArgs) {
		signal?.throwIfAborted();
		const path = resolve(cwd, expandHome(filename));
		try {
			const data = await readAttachment(path, remaining, signal);
			remaining -= data.size;
			if (data.image) images.push(data.image);
			else if (data.text)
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
