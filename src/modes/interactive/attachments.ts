import { resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { readAttachment } from "../../cli/initial-message.ts";
import { expandHome } from "../../config/index.ts";
import { detectImage } from "../../tools/fs/image.ts";
import { createFindToolDefinition } from "../../tools/index.ts";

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
	const glob = query
		.split(/[\\/]/)
		.map((segment) => {
			const letters = [...segment].map((char) => (/[?*[\]{}()!+@]/.test(char) ? `[${char}]` : char));
			return letters.length ? `*${letters.join("*")}*` : "*";
		})
		.join("/");
	const result = await createFindToolDefinition(cwd).execute("autocomplete", { pattern: glob, limit: 150 }, signal);
	const paths = result.structuredContent;
	return paths && typeof paths === "object" && !Array.isArray(paths) && "paths" in paths && Array.isArray(paths.paths)
		? paths.paths.filter((path): path is string => typeof path === "string" && !/["\r\n]/.test(path))
		: [];
}

export async function resolveAttachments(text: string, cwd: string, signal: AbortSignal) {
	const images: ImageContent[] = [];
	const files: string[] = [];
	const seen = new Set<string>();
	let total = 0;
	for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"<>]+))(?=\s|$)/g)) {
		const name = match[1] ?? match[2];
		if (!name) continue;
		const path = resolve(cwd, expandHome(name));
		if (seen.has(path)) continue;
		if (seen.size === MAX_REFERENCES)
			throw new Error(`At most ${MAX_REFERENCES} file references are allowed per message`);
		seen.add(path);
		signal.throwIfAborted();
		const attachment = await readAttachment(path, MAX_ATTACHMENT_BYTES - total, signal).catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Could not read @${name}: ${message}`, { cause: error });
		});
		total += attachment.size;
		if (attachment.image) images.push(attachment.image);
		else {
			const escaped = name.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
			files.push(`<file path="${escaped}">\n${attachment.text}\n</file>`);
		}
	}
	return { text: files.length ? `${text}\n\n${files.join("\n\n")}` : text, images };
}
