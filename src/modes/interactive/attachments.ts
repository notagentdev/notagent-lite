import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { detectImage } from "../../tools/fs/image.ts";
import { walkFiles } from "../../tools/fs/walk.ts";

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_REFERENCES = 16;

export function imageAttachment(bytes: Uint8Array): ImageContent | undefined {
	const data = Buffer.from(bytes);
	const mimeType = detectImage(data);
	if (!mimeType) return undefined;
	if (data.length > MAX_ATTACHMENT_BYTES) throw new Error("Image attachment exceeds 5 MiB");
	return { type: "image", mimeType, data: data.toString("base64") };
}

export async function findFiles(cwd: string, query: string, signal: AbortSignal): Promise<string[]> {
	const results: string[] = [];
	const matcher = query.toLowerCase().replaceAll("\\", "/");
	for await (const { entry, relativePath } of walkFiles(cwd, signal)) {
		const name = relativePath.split("\\").join("/");
		let cursor = 0;
		for (const char of name.toLowerCase()) if (char === matcher[cursor]) cursor++;
		if (cursor === matcher.length && !/["\r\n]/.test(name)) results.push(name + (entry.isDirectory() ? "/" : ""));
		if (results.length === 150) break;
	}
	return results;
}

export async function resolveAttachments(text: string, cwd: string, signal: AbortSignal) {
	const images: ImageContent[] = [];
	const files: string[] = [];
	const seen = new Set<string>();
	let total = 0;
	for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"<>]+))(?=\s|$)/g)) {
		const name = match[1] ?? match[2];
		if (!name) continue;
		const path = resolve(cwd, /^~[\\/]/.test(name) ? resolve(homedir(), name.slice(2)) : name);
		if (seen.has(path)) continue;
		if (seen.size === MAX_REFERENCES)
			throw new Error(`At most ${MAX_REFERENCES} file references are allowed per message`);
		seen.add(path);
		signal.throwIfAborted();
		const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		let bytes: Buffer;
		try {
			const stat = await file.stat();
			if (!stat.isFile()) throw new Error(`Attachment is not a regular file: ${name}`);
			const budget = MAX_ATTACHMENT_BYTES - total;
			if (stat.size > budget) throw new Error("File attachments exceed 5 MiB");
			bytes = Buffer.alloc(budget + 1);
			let offset = 0;
			while (offset < bytes.length) {
				signal.throwIfAborted();
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (offset > budget) throw new Error("File attachments exceed 5 MiB");
			bytes = bytes.subarray(0, offset);
		} finally {
			await file.close();
		}
		total += bytes.length;
		const image = imageAttachment(bytes);
		if (image) images.push(image);
		else {
			const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			if (content.includes("\0")) throw new Error(`Unsupported binary attachment: ${name}`);
			files.push(`<file path="${name.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">\n${content}\n</file>`);
		}
	}
	return { text: files.length ? `${text}\n\n${files.join("\n\n")}` : text, images };
}
