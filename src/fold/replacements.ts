import type { ProjectionReplacement } from "../session/index.ts";
import { type FoldInput, toAnalysis } from "./folds.ts";
import { foldMessage } from "./message.ts";

/**
 * What the session projection applies for the folds in force: each folded range is replaced by the entries a
 * fold keeps in place (user messages, system and tool-state updates) and one summary message. Nothing outside
 * a folded range is touched, so the context before the oldest fold's start keeps its bytes; that includes
 * earlier fold reminders, which only disappear when a fold covers them.
 */
export function foldReplacements(input: FoldInput): ProjectionReplacement[] {
	return toAnalysis(input).folds.map((fold) => ({
		firstEntryId: fold.record.firstEntryId,
		lastEntryId: fold.record.lastEntryId,
		message: foldMessage(fold.id, fold.record, fold.endTimestamp),
	}));
}
