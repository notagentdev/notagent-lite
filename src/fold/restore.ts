import { createHash, randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { writeFileAtomic } from "../fs/index.ts";
import type { SessionEntry } from "../session/index.ts";
import type { ActiveFold, FoldAnalysis } from "./folds.ts";

/** Unguessable per process, so that nobody else can place a file where a transcript will be looked for. */
const processNamespace = randomBytes(8).toString("hex");

function contentText(block: TextContent | ImageContent): string {
	if (block.type === "text") return block.text;
	// The bytes would be megabytes of text the reader cannot use; name the image instead.
	return `[Image: ${block.mimeType}, ${Buffer.byteLength(block.data, "base64")} bytes, not included]`;
}

function entryText(entry: SessionEntry): string {
	if (entry.type !== "message") {
		return `[${entry.id}] ${entry.type}\n${JSON.stringify(entry, null, 2)}`;
	}
	const { message } = entry;
	const heading = `[${entry.id}] ${message.role}`;
	switch (message.role) {
		case "user":
			return [
				heading,
				typeof message.content === "string" ? message.content : message.content.map(contentText).join("\n"),
			].join("\n");
		case "assistant":
			return [
				heading,
				...message.content.map((block) => {
					if (block.type === "toolCall") {
						return `[Tool call ${block.id}: ${block.name}]\n${JSON.stringify(block.arguments, null, 2)}`;
					}
					if (block.type === "thinking") return `[Thinking]\n${block.thinking}`;
					return block.text;
				}),
			].join("\n");
		case "toolResult":
			return [
				`${heading} ${message.toolCallId}: ${message.toolName}${message.isError ? " (error)" : ""}`,
				...message.content.map(contentText),
			].join("\n");
		default:
			return `${heading}\n${JSON.stringify(message, null, 2)}`;
	}
}

/** One folded entry in full: a tool result comes with the complete call that produced it. */
export function foldedEntryText(analysis: FoldAnalysis, entry: SessionEntry): string {
	const text = entryText(entry);
	if (entry.type !== "message" || entry.message.role !== "toolResult") return text;
	const call = analysis.callOf(entry.message.toolCallId);
	return call ? `${call.name} ${JSON.stringify(call.arguments)}\n\n${text}` : text;
}

export async function saveFoldTranscript(
	sessionId: string,
	branch: readonly SessionEntry[],
	fold: ActiveFold,
): Promise<string> {
	// A process-specific name lets a reopened journal reuse the file without keeping a session cache in memory.
	// The path is repeated in tool calls and results, so the name is kept short.
	const key = createHash("sha256")
		.update(JSON.stringify([sessionId, fold.id]))
		.digest("hex")
		.slice(0, 12);
	const path = join(tmpdir(), `notagent-lite-fold-${processNamespace}-${key}.txt`);
	try {
		await access(path);
		return path;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	const entries = branch.slice(fold.start, fold.end + 1);
	const transcript = [`Fold ${fold.id} transcript`, ...entries.map(entryText), ""].join("\n\n");
	// Use the same atomic, owner-only write as other saved tool output.
	await writeFileAtomic(path, transcript, { mode: 0o600 });
	return path;
}
