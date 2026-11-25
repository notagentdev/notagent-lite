import type { ProjectionReplacement } from "../session/index.ts";
import type { SessionEntry } from "../session/types.ts";
import { analyzeBranch } from "./folds.ts";
import { foldMessage } from "./message.ts";

/**
 * What the session projection applies for the folds in force on `branch`: each folded range is replaced by
 * the user messages inside it and one summary message. Nothing outside a folded range is touched, so the
 * context before the oldest fold's start keeps its bytes; that includes earlier fold reminders, which only
 * disappear when a fold covers them.
 */
export function foldReplacements(branch: readonly SessionEntry[]): ProjectionReplacement[] {
	return analyzeBranch(branch).folds.map((fold) => ({
		firstEntryId: fold.record.firstEntryId,
		lastEntryId: fold.record.lastEntryId,
		message: foldMessage(fold.id, fold.record, fold.endTimestamp),
	}));
}
