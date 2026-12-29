import { realpath, stat } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { attachmentPath } from "../../config/index.ts";
import {
	type AttachmentImageOptions,
	attachedImage,
	createFindToolDefinition,
	detectImage,
	readAttachment,
} from "../../tools/index.ts";

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_REFERENCES = 16;

export async function imageAttachment(
	bytes: Uint8Array,
	images: AttachmentImageOptions,
	signal: AbortSignal,
): Promise<ImageContent | undefined> {
	const data = Buffer.from(bytes);
	const mimeType = detectImage(data);
	if (!mimeType) return undefined;
	if (data.length > MAX_ATTACHMENT_BYTES) throw new Error("Image attachment exceeds 5 MiB");
	return attachedImage(data, mimeType, images, signal);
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

const FILE_BLOCK = /\n\n<file path="([^"\r\n]+)">\n[\s\S]*?\n<\/file>(?=\s|$)/g;

function* fileReferences(text: string) {
	for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"<>]+))(?=\s|$)/g)) {
		const name = match[1] ?? match[2];
		if (!name) continue;
		const escaped = name.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
		yield { name, escaped, quoted: match[1] !== undefined };
	}
}

/** Only re-opened messages can supply snapshots. A fresh prompt may contain literal file examples. */
export function snapshotPaths(draft: string): Set<string> {
	const paths = new Set<string>();
	const blocks = new Set<string>();
	const references = draft.replace(FILE_BLOCK, (_, path: string) => {
		blocks.add(path);
		return "\n\n";
	});
	if (!blocks.size) return paths;
	for (const { escaped } of fileReferences(references)) {
		if (blocks.has(escaped)) paths.add(escaped);
	}
	return paths;
}

export async function resolveAttachments(
	text: string,
	cwd: string,
	imageOptions: AttachmentImageOptions,
	signal: AbortSignal,
	restored?: ReadonlySet<string>,
) {
	const images: ImageContent[] = [];
	const files: string[] = [];
	const seen = new Set<string>();
	const embedded = new Set<string>();
	const references = !restored?.size
		? text
		: text.replace(FILE_BLOCK, (block, path: string) => {
				if (!restored.has(path)) return block;
				embedded.add(path);
				return "\n\n";
			});
	let total = 0;
	for (const { name, escaped, quoted } of fileReferences(references)) {
		if (embedded.has(escaped)) continue;
		const path = attachmentPath(name, cwd);
		// Without quotes, "@name" can also be plain text, such as a decorator or an npm scope.
		if (!quoted && !(await stat(path).catch(() => undefined))?.isFile()) continue;
		// Resolve aliases only after traversing symlinks. Keep the first spelling in the prompt.
		const key = await realpath(path).catch(() => path);
		if (seen.has(key)) continue;
		if (seen.size === MAX_REFERENCES)
			throw new Error(`At most ${MAX_REFERENCES} file references are allowed per message`);
		seen.add(key);
		signal.throwIfAborted();
		const attachment = await readAttachment(path, MAX_ATTACHMENT_BYTES - total, imageOptions, signal).catch(
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Could not read @${name}: ${message}`, { cause: error });
			},
		);
		total += attachment.size;
		if (attachment.image) images.push(attachment.image);
		else files.push(`<file path="${escaped}">\n${attachment.text}\n</file>`);
	}
	return { text: files.length ? `${text}\n\n${files.join("\n\n")}` : text, images };
}
