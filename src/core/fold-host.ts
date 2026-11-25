import { type ContextFoldHost, contextTokensSinceUsage, FOLD_REMINDER_TYPE, reminder } from "../fold/index.ts";
import { estimateTokens } from "../session/index.ts";
import type { Generation } from "./generation.ts";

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

export function measureContext(generation: Generation): number {
	const view = generation.requestView();
	const forced = generation.forcedHead();
	if (forced) return view.conversationTokens + estimateTokens(forced);
	const { anchor, tokens } = view;
	if (!anchor || generation.catalog.hiddenNames.size) return tokens;
	if (!generation.folding) return anchor.tokens + tokens - anchor.through;
	return contextTokensSinceUsage(generation.foldAnalysis(), anchor.id, anchor.message.usage) ?? tokens;
}

export async function applyReminder(
	generation: Generation,
	contextWindow: number,
	signal: AbortSignal,
	tokens?: number,
) {
	if (!generation.folding) return false;
	const text = reminder(generation.foldAnalysis(), tokens ?? measureContext(generation), contextWindow);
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
