import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { CustomMessage } from "../../session/index.ts";
import { sanitizeJson, sanitizeRecord, sanitizeText } from "../text/sanitize.ts";
import type { ExploreEntry, ToolItem, ToolResultData, TranscriptItem } from "./items.ts";

/**
 * The boundary where outside text enters the transcript: a copy of the item with every string that came from the
 * model, a tool, a file or an extension neutralised (escape sequences and control characters removed), so the
 * components only ever format safe text. Only what goes to an extension's own renderer untouched stays raw: the
 * `details`, `structuredContent` and `usage` of a tool that brings renderers, and image data.
 */
export function neutralizeItem(item: TranscriptItem): TranscriptItem {
	switch (item.kind) {
		case "user":
			return { ...item, text: sanitizeText(item.text) };
		case "assistant":
			return {
				...item,
				content: item.content.map(neutralizeAssistantBlock),
				errorMessage: optional(item.errorMessage),
			};
		case "tool":
			return neutralizeTool(item);
		case "explore":
			return { ...item, entries: item.entries.map(neutralizeExploreEntry) };
		case "bashMode":
			return {
				...item,
				command: sanitizeText(item.command),
				output: sanitizeText(item.output),
				fullOutputPath: optional(item.fullOutputPath),
			};
		case "compaction":
		case "branchSummary":
			return { ...item, summary: sanitizeText(item.summary) };
		case "skill":
			return { ...item, name: sanitizeText(item.name), content: sanitizeText(item.content) };
		case "custom":
			return { ...item, message: neutralizeCustomMessage(item.message) };
		case "notice":
			return { ...item, text: sanitizeText(item.text) };
		case "compactionProgress":
			return item;
	}
}

function optional(text: string | undefined): string | undefined {
	return text === undefined ? undefined : sanitizeText(text);
}

function neutralizeAssistantBlock(block: AssistantMessage["content"][number]): AssistantMessage["content"][number] {
	switch (block.type) {
		case "text":
			return { ...block, text: sanitizeText(block.text) };
		case "thinking":
			return { ...block, thinking: sanitizeText(block.thinking) };
		case "toolCall":
			return { ...block, name: sanitizeText(block.name) };
	}
}

function neutralizeTool(item: ToolItem): ToolItem {
	const preview = item.editPreview;
	return {
		...item,
		toolName: sanitizeText(item.toolName),
		args: sanitizeRecord(item.args),
		result: item.result === undefined ? undefined : neutralizeResult(item.result, item.renderers === undefined),
		writePreview: item.writePreview?.map(sanitizeText),
		editPreview:
			preview === undefined
				? undefined
				: preview.kind === "diff"
					? { kind: "diff", diff: sanitizeText(preview.diff) }
					: { kind: "error", error: sanitizeText(preview.error) },
	};
}

/** Content is always neutralised; details only when the built-in look reads them (no renderers of its own). */
function neutralizeResult(result: ToolResultData, builtInLook: boolean): ToolResultData {
	return {
		...result,
		content: result.content.map(neutralizeContentBlock),
		details: builtInLook ? sanitizeJson(result.details) : result.details,
	};
}

function neutralizeContentBlock(block: TextContent | ImageContent): TextContent | ImageContent {
	return block.type === "text"
		? { ...block, text: sanitizeText(block.text) }
		: { ...block, mimeType: sanitizeText(block.mimeType) };
}

export function neutralizeExploreEntry(entry: ExploreEntry): ExploreEntry {
	return { ...entry, args: sanitizeRecord(entry.args) };
}

function neutralizeCustomMessage(message: CustomMessage): CustomMessage {
	return {
		...message,
		customType: sanitizeText(message.customType),
		content:
			typeof message.content === "string" ? sanitizeText(message.content) : message.content.map(neutralizeContentBlock),
	};
}
