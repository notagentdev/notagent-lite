import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { detectImage, type ImageRequest, inlineImage } from "./image.ts";

/** How an attached image is prepared: the same way as one that the read tool returns. */
export type AttachmentImageOptions = Pick<ImageRequest, "resize" | "options">;

export async function attachedImage(
	bytes: Uint8Array,
	mimeType: string,
	images: AttachmentImageOptions,
	signal?: AbortSignal,
): Promise<ImageContent> {
	const inline = await inlineImage({ ...images, bytes, mimeType }, signal);
	if (!inline) throw new Error("the image could not be decoded or made small enough");
	return { type: "image", mimeType: inline.mimeType, data: inline.data };
}

export async function readAttachment(
	path: string,
	limit: number,
	images: AttachmentImageOptions,
	signal?: AbortSignal,
) {
	const data = await readAttachmentBytes(path, limit, signal);
	const mimeType = detectImage(data);
	if (mimeType) return { size: data.length, image: await attachedImage(data, mimeType, images, signal) };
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
