import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";
import type { SessionEntry } from "../session/index.ts";
import type { CompactionDetails, FileOperations } from "./types.ts";

export function createFileOps(): FileOperations {
	return { read: new Set(), written: new Set(), edited: new Set() };
}

export function carryFileOps(entry: SessionEntry, files: FileOperations): void {
	if (entry.type !== "compaction" && entry.type !== "branch_summary") return;
	if (entry.fromHook || typeof entry.details !== "object" || entry.details === null) return;
	const { details } = entry;
	if ("readFiles" in details && Array.isArray(details.readFiles)) {
		for (const file of details.readFiles) if (typeof file === "string") files.read.add(file);
	}
	if ("modifiedFiles" in details && Array.isArray(details.modifiedFiles)) {
		for (const file of details.modifiedFiles) if (typeof file === "string") files.edited.add(file);
	}
}

function addFileOp(name: string, args: Record<string, unknown> | undefined, files: FileOperations): void {
	const path = args?.path;
	if (typeof path !== "string" || path.length === 0) return;
	if (name === "read") files.read.add(path);
	if (name === "write") files.written.add(path);
	if (name === "edit") files.edited.add(path);
}

export function recordFileOps(message: AgentMessage, files: FileOperations): void {
	if (message.role === "assistant") {
		for (const block of message.content) {
			if (block.type === "toolCall") addFileOp(block.name, block.arguments, files);
		}
	} else if (message.role === "toolResult") {
		for (const call of message.nestedCalls?.calls ?? []) addFileOp(call.name, call.arguments, files);
	}
}

export function fileDetails(files: FileOperations): CompactionDetails {
	const modified = new Set([...files.written, ...files.edited]);
	return {
		readFiles: [...files.read].filter((file) => !modified.has(file)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

export function formatFiles({ readFiles, modifiedFiles }: CompactionDetails): string {
	let text = "";
	if (readFiles.length) text += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
	if (modifiedFiles.length) text += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
	return text;
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const lastUnit = text.charCodeAt(limit - 1);
	const end = lastUnit >= 0xd800 && lastUnit <= 0xdbff ? limit - 1 : limit;
	return `${text.slice(0, end)}\n\n[... ${text.length - end} more characters truncated]`;
}

function serializeMessage(message: AgentMessage, linkTools: boolean): string {
	switch (message.role) {
		case "user":
		case "custom": {
			const text = contentText(message.content, "");
			return text ? `[User]: ${text}` : "";
		}
		case "assistant": {
			const text = contentText(message.content);
			const calls = message.content.flatMap((block) => {
				if (block.type !== "toolCall") return [];
				const args = Object.entries(block.arguments)
					.map(([name, value]) => `${name}=${JSON.stringify(value)}`)
					.join(", ");
				const call = `${block.name}(${truncate(args, 2000)})`;
				return [linkTools ? `${block.id}: ${call}` : call];
			});
			const parts = [];
			if (text) parts.push(`[Assistant]: ${text}`);
			if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
			return parts.join("\n\n");
		}
		case "toolResult": {
			const text = contentText(message.content, "");
			const evidence = text || (message.content.some((block) => block.type === "image") ? "[image]" : "");
			if (linkTools) {
				return `[Tool result ${message.toolCallId}${message.isError ? " (error)" : ""}]: ${truncate(evidence, 2000)}`;
			}
			return evidence ? `[Tool result]: ${truncate(evidence, 2000)}` : "";
		}
		case "bashExecution": {
			if (message.excludeFromContext) return "";
			const output = message.output ? `\`\`\`\n${truncate(message.output, 2000)}\n\`\`\`` : "(no output)";
			const status = message.cancelled
				? "\n\n(command cancelled)"
				: message.exitCode
					? `\n\nCommand exited with code ${message.exitCode}`
					: "";
			const truncation = message.fullOutputPath
				? `Output truncated. Full output: ${message.fullOutputPath}${message.fullOutputError ? ` (${message.fullOutputError})` : ""}`
				: message.fullOutputError
					? `Output truncated. Could not save the full output: ${message.fullOutputError}`
					: "Output truncated";
			return `[User]: Ran \`${message.command}\`\n${output}${status}${message.truncated ? `\n\n[${truncation}]` : ""}`;
		}
		case "branchSummary":
			return `[User]: The following is a summary of a branch that this conversation came back from:\n\n<summary>\n${message.summary}</summary>`;
		case "compactionSummary":
			return `[User]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n${message.summary}\n</summary>`;
		default:
			return "";
	}
}

export function serializeConversation(messages: Message[]): string {
	return messages
		.map((message) => serializeMessage(message, false))
		.filter(Boolean)
		.join("\n\n");
}

export function serializeEvidence(message: AgentMessage): string {
	return serializeMessage(message, true);
}

/** The text of each message that has one. */
export function serializeHistory(messages: readonly AgentMessage[]): string[] {
	return messages.map((message) => serializeMessage(message, false)).filter(Boolean);
}

/** Boundaries crossed by a tool call and its result, even when other messages intervene. */
export function crossedToolBoundaries(groups: readonly (readonly AgentMessage[])[]): boolean[] {
	const calls = new Map<string, { positions: number[]; next: number }>();
	const changes = new Int32Array(groups.length + 1);
	for (const [index, messages] of groups.entries()) {
		for (const message of messages) {
			if (message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error") {
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					const queue = calls.get(block.id);
					if (queue) queue.positions.push(index);
					else calls.set(block.id, { positions: [index], next: 0 });
				}
			} else if (message.role === "toolResult") {
				const queue = calls.get(message.toolCallId);
				const call = queue?.positions[queue.next];
				if (!queue || call === undefined) continue;
				queue.next++;
				if (queue.next === queue.positions.length) calls.delete(message.toolCallId);
				if (call === index) continue;
				changes[call + 1] = (changes[call + 1] ?? 0) + 1;
				changes[index + 1] = (changes[index + 1] ?? 0) - 1;
			}
		}
	}
	let open = 0;
	return Array.from(changes, (change) => {
		open += change;
		return open > 0;
	});
}
