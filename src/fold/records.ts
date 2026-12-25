import type { SessionEntry } from "../session/index.ts";

/** `customType` of the entry that records a fold. Its entry id is the public fold id. */
export const FOLD_ENTRY_TYPE = "context_fold";
/** `customType` of the entry that takes a fold back. */
export const UNFOLD_ENTRY_TYPE = "context_unfold";
/** `customType` of the synthetic message that stands in for a folded range. */
export const FOLD_MESSAGE_TYPE = "context_fold";
/** `customType` of the hidden custom message that reminds the model to fold. */
export const FOLD_REMINDER_TYPE = "context_fold_reminder";

/** The data of a fold entry. `firstEntryId` and `lastEntryId` are inclusive raw entry ids. */
export interface FoldRecord {
	firstEntryId: string;
	lastEntryId: string;
	summary: string;
	steps: number;
	foldedTokens: number;
	/** The list of folded results shown below the summary (see `resultIndex`). Older records have none. */
	index?: string;
	/** Set when the runtime folded because a reminder went unanswered. */
	automatic?: true;
}

/** The data of an unfold entry. */
export interface UnfoldRecord {
	foldId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Readers default an omitted count to zero; any other non-count makes the record malformed. */
function readCount(value: unknown): number | undefined {
	if (value === undefined) return 0;
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The fold record carried by `entry`, or undefined when it is not a well-formed fold entry. */
export function readFoldRecord(entry: SessionEntry): FoldRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== FOLD_ENTRY_TYPE || !isRecord(entry.data)) return undefined;
	const { firstEntryId, lastEntryId, summary, index, automatic } = entry.data;
	const steps = readCount(entry.data.steps);
	const foldedTokens = readCount(entry.data.foldedTokens);
	if (typeof firstEntryId !== "string" || typeof lastEntryId !== "string" || typeof summary !== "string") {
		return undefined;
	}
	if (steps === undefined || foldedTokens === undefined) return undefined;
	if (index !== undefined && typeof index !== "string") return undefined;
	return {
		firstEntryId,
		lastEntryId,
		summary,
		steps,
		foldedTokens,
		...(index ? { index } : {}),
		...(automatic === true ? { automatic } : {}),
	};
}

/** The id of the fold that `entry` takes back, or undefined when it is not a well-formed unfold entry. */
export function readUnfoldTarget(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom" || entry.customType !== UNFOLD_ENTRY_TYPE || !isRecord(entry.data)) return undefined;
	return typeof entry.data.foldId === "string" ? entry.data.foldId : undefined;
}
