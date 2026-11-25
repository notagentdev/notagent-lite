import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import type { ModelImageResizeOptions } from "@earendil-works/pi-ai";
import Type from "typebox";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { detectImage, inlineImage, SNIFF_BYTES } from "./fs/image.ts";
import { checkAbort, hasCode, resolveToolPath } from "./fs/paths.ts";
import { BYTE_OFFSET, readBytePage, readLinePage, validateReadRange } from "./fs/read-text.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./output/index.ts";
import type { ReadToolDetails, ReadToolOptions, ReadToolOutput, TypeBoxAgentTool } from "./types.ts";

export type { ReadOperations, ReadToolDetails, ReadToolInput, ReadToolOptions, ReadToolOutput } from "./types.ts";

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Positive maximum number of lines to read" })),
});

const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: ["Use read to examine files instead of cat or sed."],
} as const;

async function sniff(path: string, signal?: AbortSignal): Promise<string | undefined> {
	const handle = await open(path, "r");
	try {
		checkAbort(signal);
		const buffer = Buffer.alloc(SNIFF_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		checkAbort(signal);
		return detectImage(buffer.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}

function textResult(text: string, details?: ReadToolDetails) {
	return { content: [{ type: "text" as const, text }], details, structuredContent: text };
}

async function imageResult(
	mimeType: string,
	load: () => Promise<Buffer>,
	resize: boolean,
	options?: ModelImageResizeOptions,
	signal?: AbortSignal,
	unsupported?: string,
) {
	const note = `Read image file [${mimeType}]`;
	if (unsupported !== undefined) {
		return textResult(`${note}\n[Image omitted: the current model does not accept image input.]`, {
			imageUnsupportedByModel: unsupported,
		});
	}
	const bytes = await load();
	const image = await inlineImage({ bytes, mimeType, resize, options }, signal);
	checkAbort(signal);
	if (!image) {
		const reason =
			mimeType === "image/bmp"
				? "could not be converted to a supported inline image format"
				: "could not be resized below the inline image size limit";
		return textResult(`${note}\n[Image omitted: ${reason}.]`);
	}
	const block = { type: "image" as const, data: image.data, mimeType: image.mimeType };
	const imageNote = [`Read image file [${image.mimeType}]`, ...image.hints].join("\n");
	const structuredContent: ReadToolOutput = { ...block, note: imageNote };
	return { content: [{ type: "text" as const, text: imageNote }, block], details: undefined, structuredContent };
}

async function* bufferStream(load: () => Promise<Buffer>): AsyncIterable<Buffer> {
	yield await load();
}

async function* skipBytes(chunks: AsyncIterable<Uint8Array>, start: number, signal?: AbortSignal) {
	let remaining = start;
	for await (const chunk of chunks) {
		checkAbort(signal);
		const offset = Math.min(remaining, chunk.length);
		remaining -= offset;
		if (offset < chunk.length) yield chunk.subarray(offset);
	}
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): FileToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const ops = options?.operations;
	const exists =
		ops &&
		(async (absolute: string) => {
			try {
				await ops.access(absolute);
				return true;
			} catch (error) {
				if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
				throw error;
			}
		});
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(toolCallId, { path, offset = 1, limit }, signal, onUpdate, ctx) {
			checkAbort(signal);
			validateReadRange(offset, limit);
			const absolute = await resolveToolPath(path, ctx?.cwd || cwd, exists, signal);
			const metadata = ops ? undefined : await stat(absolute);
			if (metadata && !metadata.isFile()) throw new Error(`Cannot read a non-regular file: ${path}`);
			checkAbort(signal);
			const start = offset >= BYTE_OFFSET ? offset - BYTE_OFFSET : undefined;
			const load = () => (ops ? ops.readFile(absolute) : readFile(absolute, { signal }));
			const mime =
				start !== undefined
					? undefined
					: ops
						? await ops.detectImageMimeType?.(absolute)
						: await sniff(absolute, signal);
			checkAbort(signal);
			if (mime) {
				const model = ctx?.model;
				return imageResult(
					mime,
					load,
					options?.autoResizeImages ?? true,
					model?.inputLimits?.images?.resize ?? options?.resizeOptions,
					signal,
					model && !model.input.includes("image") ? model.id : undefined,
				);
			}
			const source = ops
				? (ops.createReadStream?.(absolute, { signal }) ?? bufferStream(load))
				: createReadStream(absolute, { start, signal });
			const page =
				start === undefined
					? await readLinePage(source, offset, limit, metadata?.size, signal)
					: await readBytePage(ops ? skipBytes(source, start, signal) : source, start, limit, signal);
			return textResult(page.text, page.details);
		},
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): TypeBoxAgentTool<typeof readSchema> {
	return wrapFileTool(createReadToolDefinition(cwd, options));
}
