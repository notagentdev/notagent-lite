import { estimateRequestTokens } from "../compaction/index.ts";
import {
	type ContextFoldHost,
	contextTokensSinceUsage,
	FOLD_REMINDER_TYPE,
	foldReplacements,
	reminder,
} from "../fold/index.ts";
import { estimateContextTokens } from "../session/index.ts";
import type { Generation } from "./generation.ts";
import { requestTranscript } from "./request.ts";

export function foldHost(generation: Generation): ContextFoldHost {
	return {
		analysis: () => generation.foldAnalysis(),
		contextFill: () => {
			const contextWindow = generation.model?.contextWindow ?? 0;
			return { contextWindow, tokens: measureContext(generation) };
		},
		appendAtomically(decide) {
			const signal = generation.signal;
			return generation.writes.run(async () => {
				signal?.throwIfAborted();
				const appended = decide(generation.foldAnalysis());
				const entryId = await generation.session.appendCustomEntry(appended.customType, appended.data);
				generation.announceEntry(entryId);
				return { entryId, appended };
			});
		},
	};
}

export function replacements(generation: Generation) {
	if (!generation.folding) return [];
	const leaf = generation.session.getLeafId();
	if (!generation.folds || generation.folds.leaf !== leaf)
		generation.folds = { leaf, replacements: foldReplacements(generation.foldAnalysis()) };
	return generation.folds.replacements;
}

export function measureContext(generation: Generation, system = generation.system): number {
	const projected = generation.project();
	const messages = requestTranscript(system, projected.messages, generation.runSystem !== undefined);
	const estimate = estimateContextTokens(messages);
	if (estimate.lastUsageIndex === null) return estimateRequestTokens({ messages });
	if (!generation.folding) return estimate.tokens;
	const anchor = messages[estimate.lastUsageIndex];
	if (anchor?.role !== "assistant") return estimate.tokens;
	const id =
		generation.messageIds.get(anchor) ??
		projected.entries.findLast(({ messages }) => messages.includes(anchor))?.sourceEntry.id;
	const corrected = id ? contextTokensSinceUsage(generation.foldAnalysis(), id, anchor.usage) : undefined;
	return corrected ?? estimateRequestTokens({ messages });
}

export async function applyReminder(generation: Generation, contextWindow: number, signal: AbortSignal) {
	if (!generation.folding) return false;
	const text = reminder(generation.foldAnalysis(), measureContext(generation), contextWindow);
	if (text)
		await generation.commit(
			{
				role: "custom",
				customType: FOLD_REMINDER_TYPE,
				content: text,
				display: false,
				timestamp: Date.now(),
			},
			{ signal, announce: true },
		);
	return !!text;
}
