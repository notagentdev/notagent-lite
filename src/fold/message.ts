import type { CustomMessage } from "../session/types.ts";
import { FOLD_MESSAGE_TYPE, type FoldRecord } from "./records.ts";

/** Longest entry id the session generates (a UUID); bounds a summary's size before its fold id exists. */
const MAX_ENTRY_ID_LENGTH = 36;

/** Recognizes the text {@link foldMessageText} produces; the pattern mirrors its header exactly. */
const SUMMARY_TEXT =
	/^\[Folded context (\S+): \d+ step\(s\), about \d+ tokens of earlier work, replaced by the summary below\. context_fold with action "unfold" and fold_id "\1" restores it; action "search" looks inside it\.\]\n\n/;

/** Milliseconds since the epoch of an entry timestamp, or zero when it does not parse. */
function epochMillis(timestamp: string): number {
	const millis = Date.parse(timestamp);
	return Number.isNaN(millis) ? 0 : millis;
}

/** The text of the message that stands in for a folded range: a header naming the fold, then the summary. */
export function foldMessageText(foldId: string, record: FoldRecord): string {
	const header =
		`[Folded context ${foldId}: ${record.steps} step(s), about ${record.foldedTokens} tokens of earlier work, ` +
		`replaced by the summary below. context_fold with action "unfold" and fold_id "${foldId}" restores it; ` +
		`action "search" looks inside it.]`;
	return `${header}\n\n${record.summary}`;
}

/** Whether `text` is the text of a fold summary message. */
export function isFoldSummaryText(text: string): boolean {
	return SUMMARY_TEXT.test(text);
}

/**
 * An upper bound of the estimated tokens of the summary message for `record`, whatever id its fold entry
 * gets. The estimate of a custom message with text content is its length divided by four, rounded up; the
 * fold id appears twice in the header.
 */
export function foldMessageTokenBound(record: FoldRecord): number {
	return Math.ceil((foldMessageText("", record).length + 2 * MAX_ENTRY_ID_LENGTH) / 4);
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
	return {
		role: "custom",
		customType: FOLD_MESSAGE_TYPE,
		content: foldMessageText(foldId, record),
		display: false,
		details: { foldId },
		timestamp: epochMillis(endTimestamp),
	};
}
