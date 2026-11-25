import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";

function contentLength(content: string | { type: string; text?: string }[]): number {
	if (typeof content === "string") return content.length;
	let length = 0;
	for (const block of content) {
		if (block.type === "text") length += block.text?.length ?? 0;
		if (block.type === "image") length += 4800;
	}
	return length;
}

export function estimateTokens(message: AgentMessage): number {
	let length = 0;
	switch (message.role) {
		case "system":
			length = contentLength(message.content);
			for (const [name, section] of Object.entries(message.sections ?? {}))
				length += section?.length ?? `Removed system prompt section "${name}".`.length;
			if (message.toolsAdded) length += JSON.stringify(message.toolsAdded).length;
			if (message.toolsRemoved) length += JSON.stringify(message.toolsRemoved).length;
			break;
		case "user":
		case "custom":
		case "toolResult":
			length = contentLength(message.content);
			break;
		case "assistant":
			for (const block of message.content) {
				if (block.type === "text") length += block.text.length;
				if (block.type === "thinking") length += block.thinking.length;
				if (block.type === "toolCall") length += block.name.length + JSON.stringify(block.arguments).length;
			}
			break;
		case "bashExecution":
			length = message.command.length + message.output.length;
			break;
		case "branchSummary":
		case "compactionSummary":
			length = message.summary.length;
			break;
	}
	return Math.ceil(length / 4);
}

export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

export function estimateContextTokens(messages: readonly AgentMessage[]): ContextUsageEstimate {
	let trailingTokens = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message) continue;
		if (
			message.role === "assistant" &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted" &&
			message.usage
		) {
			const usageTokens = calculateContextTokens(message.usage);
			if (usageTokens > 0)
				return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: index };
		}
		trailingTokens += estimateTokens(message);
	}
	return { tokens: trailingTokens, usageTokens: 0, trailingTokens, lastUsageIndex: null };
}
