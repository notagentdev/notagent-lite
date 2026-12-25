import type { Model } from "@earendil-works/pi-ai";
import {
	automaticFold,
	type ContextFoldHost,
	FOLD_REMINDER_TYPE,
	foldTokenCorrection,
	outputsToPack,
	reminder,
} from "../fold/index.ts";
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

/**
 * Folds on the model's behalf when it left the last reminder unanswered. Not without the context_fold tool,
 * because the model could then never read the originals again.
 */
async function foldUnanswered(generation: Generation, model: Model<string>, signal: AbortSignal): Promise<boolean> {
	if (!generation.settings.getAutomaticFolding() || !generation.catalog.canRecoverFolds) return false;
	if (!generation.foldAnalysis(model).reminderStanding) return false;
	return generation.writes.run(async () => {
		signal.throwIfAborted();
		const tokens = measureContext(generation, model);
		const planned = automaticFold(generation.foldAnalysis(model), tokens, model.contextWindow);
		if (!planned) return false;
		generation.announceEntry(await generation.session.appendCustomEntry(planned.customType, planned.data));
		return true;
	});
}

/** Shortens large results two requests already carried (the packOutputs experiment). */
async function packOutputs(generation: Generation, model: Model<string>, signal: AbortSignal): Promise<boolean> {
	if (!generation.experimental.packOutputs || generation.opaquePayload || !generation.catalog.canRecoverFolds)
		return false;
	return generation.writes.run(async () => {
		signal.throwIfAborted();
		const outputs = outputsToPack(generation.foldAnalysis(model));
		for (const { entryId, text } of outputs)
			generation.announceEntry(await generation.session.appendContextEdit(entryId, { content: text }));
		return outputs.length > 0;
	});
}

/**
 * Before a request: folds if a reminder went unanswered, else reminds if a fold is due, else packs large
 * results. True if the context changed.
 */
export async function maintainFolds(generation: Generation, model: Model<string>, signal: AbortSignal) {
	if (!generation.folding) return false;
	if (await foldUnanswered(generation, model, signal)) return true;
	const text = reminder(generation.foldAnalysis(model), measureContext(generation, model), model.contextWindow);
	// A fold is about to remove these results, so packing them now would only cost cache.
	if (!text) return packOutputs(generation, model, signal);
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
	return true;
}
