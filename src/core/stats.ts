import type { Usage } from "@earendil-works/pi-ai";
import type { SessionManager } from "../session/index.ts";
import type { ContextUsage, SessionStats } from "./types.ts";

export function contextUsage(tokens: number, contextWindow: number): ContextUsage {
	return { tokens, contextWindow, percent: contextWindow > 0 ? (tokens * 100) / contextWindow : null };
}

export interface RequestUsage {
	entryId: string;
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
}

export function sessionStats(
	session: SessionManager,
	context?: ContextUsage,
): SessionStats & {
	requests: RequestUsage[];
	cacheHitRate: number | null;
} {
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const requests: RequestUsage[] = [];
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let totalMessages = 0;
	let cost = 0;
	let lastModel: { provider: string; model: string } | undefined;
	const record = (entryId: string, kind: string, provider: string, model: string, usage: Usage) => {
		requests.push({ entryId, kind, provider, model, usage });
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
		totals.total += usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		cost += usage.cost.total;
	};
	for (const entry of session.getEntries()) {
		if (entry.type === "usage") record(entry.id, entry.kind, entry.provider, entry.model, entry.usage);
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage)
			record(entry.id, entry.type, lastModel?.provider ?? "", lastModel?.model ?? "", entry.usage);
		if (entry.type === "custom_message" || entry.type === "branch_summary" || entry.type === "compaction")
			totalMessages++;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "system") totalMessages++;
		if (message.role === "user") userMessages++;
		if (message.role === "toolResult") {
			toolResults++;
			if (message.usage) record(entry.id, "tool", "", message.toolName, message.usage);
		}
		if (message.role === "assistant") {
			assistantMessages++;
			toolCalls += message.content.filter(({ type }) => type === "toolCall").length;
			lastModel = { provider: message.provider, model: message.responseModel ?? message.model };
			record(entry.id, "assistant", lastModel.provider, lastModel.model, message.usage);
		}
	}
	const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
	return {
		sessionId: session.getSessionId(),
		sessionFile: session.getSessionFile(),
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults,
		totalMessages,
		tokens: totals,
		cost,
		requests,
		cacheHitRate: prompt ? totals.cacheRead / prompt : null,
		contextUsage: context,
	};
}
