import type { Model } from "@earendil-works/pi-ai";
import { type ContextFoldHost, FOLD_REMINDER_TYPE, foldTokenCorrection, reminder } from "../fold/index.ts";
import { keepsSystemMessagesInPlace } from "../models/index.ts";
import { estimateTokens } from "../session/index.ts";
import type { Generation } from "./generation.ts";

export function foldHost(generation: Generation): ContextFoldHost {
	return {
		analysis: () => generation.foldAnalysis(),
		prunedOutput: (id) => (generation.allowPrunedRecovery ? generation.requestView().pruned.get(id) : undefined),
		contextTokens: () => measureContext(generation),
		sessionId: generation.session.getSessionId(),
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

export function measureContext(
	generation: Generation,
	model = generation.dispatchedModel ?? generation.model,
	floorAtEstimate = false,
): number {
	const view = generation.requestView();
	const forced = generation.forcedHead();
	const inPlace = keepsSystemMessagesInPlace(model);
	const tokens = forced ? view.conversationTokens + estimateTokens(forced) : view.tokens(inPlace);
	const { anchor } = view;
	if (!anchor) return tokens;
	const through =
		anchor.conversationThrough + (generation.forcedUsage.get(anchor.id) ?? view.systemThroughAnchor(inPlace));
	const analysis = generation.folding ? generation.foldAnalysis(model) : undefined;
	const index = analysis?.indexOf(anchor.id);
	const correction =
		analysis && index !== undefined && index >= analysis.first ? foldTokenCorrection(analysis, index) : 0;
	return Math.max(floorAtEstimate ? tokens : 0, anchor.tokens + tokens - through + correction);
}

export async function applyReminder(generation: Generation, model: Model<string>, signal: AbortSignal) {
	if (!generation.folding) return false;
	const text = reminder(generation.foldAnalysis(model), measureContext(generation, model), model.contextWindow);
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
