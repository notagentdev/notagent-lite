import { Worker } from "node:worker_threads";
import type { ImageContent, ModelImageResizeOptions } from "@earendil-works/pi-ai";
import { checkAbort } from "./paths.ts";

export const SNIFF_BYTES = 4100;

export function detectImage(bytes: Buffer, allowAnimatedPng = false): string | undefined {
	if (bytes.length < 6) return undefined;
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) return "image/jpeg";
	if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
	if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	if (bytes.length >= 26 && bytes.toString("ascii", 0, 2) === "BM") {
		const header = bytes.readUInt32LE(14);
		const planes = header === 12 ? 22 : 26;
		const size = bytes.readUInt32LE(2);
		const data = bytes.readUInt32LE(10);
		if (
			(header === 12 || (header >= 40 && header <= 124)) &&
			bytes.length >= planes + 4 &&
			data >= 14 + header &&
			(!size || data < size) &&
			bytes.readUInt16LE(planes) === 1 &&
			[1, 4, 8, 16, 24, 32].includes(bytes.readUInt16LE(planes + 2))
		)
			return "image/bmp";
	}
	if (
		bytes.length < 16 ||
		bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
		bytes.readUInt32BE(8) !== 13 ||
		bytes.toString("ascii", 12, 16) !== "IHDR"
	)
		return undefined;
	for (let offset = 8; offset + 8 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
		const chunk = bytes.toString("ascii", offset + 4, offset + 8);
		if (chunk === "acTL" && !allowAnimatedPng) return undefined;
		if (chunk === "IDAT") break;
	}
	return "image/png";
}

export interface ImageRequest {
	bytes: Uint8Array;
	mimeType: string;
	resize: boolean;
	/** Decode even when returning the original bytes, e.g. for an image supplied by MCP. */
	validate?: boolean;
	options?: ModelImageResizeOptions;
}

export interface InlineImage {
	data: string;
	mimeType: string;
	hints: string[];
}

/** Verify the encoding without resizing or re-encoding the supported image formats. */
export async function verifiedImage(bytes: Buffer, signal?: AbortSignal): Promise<ImageContent | undefined> {
	const mimeType = detectImage(bytes, true);
	if (!mimeType) return;
	const image = await inlineImage({ bytes, mimeType, resize: false, validate: true }, signal);
	if (image) return { type: "image", data: image.data, mimeType: image.mimeType };
}

export async function inlineImage(request: ImageRequest, signal?: AbortSignal): Promise<InlineImage | null> {
	checkAbort(signal);
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
	const bytes = new Uint8Array(request.bytes);
	const worker = new Worker(new URL(`./image-worker.${extension}`, import.meta.url), {
		workerData: { ...request, bytes },
		transferList: [bytes.buffer],
	});
	const completion = Promise.withResolvers<InlineImage | null>();
	const abort = () => completion.reject(new Error("Operation aborted"));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		worker.once("message", completion.resolve);
		worker.once("error", completion.reject);
		worker.once("exit", (code) => completion.reject(new Error(`Image worker exited with code ${code}`)));
		return await completion.promise;
	} finally {
		signal?.removeEventListener("abort", abort);
		await worker.terminate();
	}
}
