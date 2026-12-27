import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntry, ReadonlySessionManager, SessionEntry } from "../session/index.ts";
import { projectContextEntry, validateSummarySuffix } from "../session/index.ts";
import {
	carryFileOps,
	createFileOps,
	crossedToolBoundaries,
	fileDetails,
	formatFiles,
	recordFileOps,
	serializeEvidence,
} from "./evidence.ts";
import { DEFAULT_COMPACTION_SETTINGS, estimateSummaryText } from "./planning.ts";
import { BRANCH_SUMMARY_PREAMBLE, BRANCH_SUMMARY_PROMPT } from "./prompts.ts";
import {
	requestSummary,
	SummarizationError,
	type SummaryAttempts,
	summaryRequestTokens,
	withAdditionalFocus,
} from "./summarize.ts";
import {
	type BranchPreparation,
	BranchSummaryBudgetError,
	type BranchSummaryResult,
	type CollectEntriesResult,
	type GenerateBranchSummaryOptions,
} from "./types.ts";

export function collectEntriesForBranchSummary(
	session: Pick<ReadonlySessionManager, "getBranch">,
	oldLeafId: string | null,
	targetId: string,
): CollectEntriesResult {
	if (oldLeafId === null) return { entries: [], commonAncestorId: null };
	const oldPath = session.getBranch(oldLeafId);
	const targetPath = session.getBranch(targetId);
	let shared = 0;
	while (shared < oldPath.length && oldPath[shared]?.id === targetPath[shared]?.id) shared++;

	return {
		entries: oldPath.slice(shared),
		commonAncestorId: oldPath[shared - 1]?.id ?? null,
	};
}

// A branch suffix may begin at a tool result or contain a checkpoint anchored in its ancestor.
function branchMessages(entries: SessionEntry[]): AgentMessage[] {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of entries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}

	return entries.flatMap((entry) => projectContextEntry(entry, edits.get(entry.id)));
}

function withBranchEvidence(
	entries: SessionEntry[],
	tokenBudget: number,
	projectedMessages?: readonly AgentMessage[],
): BranchPreparation & { conversation: string } {
	const fileOps = createFileOps();
	for (const entry of entries) carryFileOps(entry, fileOps);
	const rawMessages = branchMessages(entries);
	for (const message of rawMessages) recordFileOps(message, fileOps);
	const messages = projectedMessages ?? rawMessages;
	if (tokenBudget <= 0) return { messages: [], fileOps, totalTokens: 0, conversation: "" };

	const serialized = messages.map(serializeEvidence);
	const crossed = crossedToolBoundaries(messages.map((message) => [message]));
	let end = messages.length;
	let tokens = 0;
	const chunks: string[] = [];
	for (let start = messages.length - 1; start >= 0; start--) {
		if (crossed[start]) continue;
		const chunk = serialized.slice(start, end).filter(Boolean).join("\n\n");
		const estimate = chunk ? estimateSummaryText(chunk + (chunks.length ? "\n\n" : "")) : 0;
		if (tokens + estimate > tokenBudget) break;
		if (chunk) chunks.push(chunk);
		tokens += estimate;
		end = start;
	}
	const conversation = chunks.reverse().join("\n\n");
	return {
		messages: conversation ? messages.slice(end).filter((message, index) => Boolean(serialized[end + index])) : [],
		fileOps,
		totalTokens: estimateSummaryText(conversation),
		conversation,
	};
}

export function prepareBranchEntries(
	entries: SessionEntry[],
	tokenBudget = 0,
	projectedMessages?: readonly AgentMessage[],
): BranchPreparation {
	const { messages, fileOps, totalTokens } = withBranchEvidence(entries, tokenBudget, projectedMessages);
	return { messages, fileOps, totalTokens };
}

export async function generateBranchSummary(
	entries: SessionEntry[],
	options: GenerateBranchSummaryOptions,
	projectedMessages?: readonly AgentMessage[],
): Promise<BranchSummaryResult & SummaryAttempts> {
	if (options.signal.aborted) return { aborted: true, attempts: [] };
	validateSummarySuffix(entries);

	const instructions =
		options.replaceInstructions && options.customInstructions
			? options.customInstructions
			: withAdditionalFocus(BRANCH_SUMMARY_PROMPT, options.customInstructions);
	const prompt = (conversation: string) => `<conversation>\n${conversation}\n</conversation>\n\n${instructions}`;
	const reserve = Math.max(options.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens, 1);
	const budget = options.model.contextWindow - reserve - summaryRequestTokens(prompt(""));
	const { conversation, fileOps } = withBranchEvidence(entries, budget, projectedMessages);
	if (!conversation) {
		const messages = projectedMessages ?? branchMessages(entries);
		if (!messages.some(serializeEvidence)) return { summary: "No content to summarize", attempts: [] };
		const budgetError = new BranchSummaryBudgetError(budget);
		return { error: budgetError.message, budgetError, attempts: [] };
	}

	try {
		const result = await requestSummary(prompt(conversation), options);
		if (options.signal.aborted) return { aborted: true, usage: result.usage, attempts: result.attempts };
		const details = fileDetails(fileOps);
		return {
			summary: BRANCH_SUMMARY_PREAMBLE + result.text + formatFiles(details),
			usage: result.usage,
			attempts: result.attempts,
			...details,
		};
	} catch (error) {
		if (!(error instanceof SummarizationError)) throw error;
		const { usage, attempts } = error;
		return error.aborted ? { aborted: true, usage, attempts } : { error: error.message, usage, attempts };
	}
}
