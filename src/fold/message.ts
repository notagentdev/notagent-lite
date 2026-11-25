import type { CustomMessage } from "../session/types.ts";
import { FOLD_MESSAGE_TYPE, type FoldRecord } from "./records.ts";

/** Milliseconds since the epoch of an entry timestamp, or zero when it does not parse. */
function epochMillis(timestamp: string): number {
	const millis = Date.parse(timestamp);
	return Number.isNaN(millis) ? 0 : millis;
}

/**
 * The hidden message that stands in for a folded range. It is a pure function of the fold entry's id,
 * its record and the timestamp of the range's last entry, so every build produces the same bytes.
 */
export function foldMessage(
	foldId: string,
	record: FoldRecord,
	endTimestamp: string,
): CustomMessage<{ foldId: string }> {
	const header =
		`[Folded context ${foldId}: ${record.steps} step(s), about ${record.foldedTokens} tokens of earlier work, ` +
		`replaced by the summary below. context_fold with action "unfold" and fold_id "${foldId}" restores it; ` +
		`action "search" looks inside it.]`;
	return {
		role: "custom",
		customType: FOLD_MESSAGE_TYPE,
		content: `${header}\n\n${record.summary}`,
		display: false,
		details: { foldId },
		timestamp: epochMillis(endTimestamp),
	};
}
