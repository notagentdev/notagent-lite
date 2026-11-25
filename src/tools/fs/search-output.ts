import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from "../output/index.ts";
import type { TruncationResult } from "../types.ts";

export function textOutput<Details>(text: string, details?: Details) {
	return { content: [{ type: "text" as const, text }], details };
}

export function searchOutput() {
	const rows: string[] = [];
	let bytes = 0;
	let lines = 0;
	return {
		add(row: string) {
			if (bytes <= DEFAULT_MAX_BYTES) rows.push(row);
			bytes += Buffer.byteLength(row) + (lines === 0 ? 0 : 1);
			lines += row.split("\n").length;
		},
		get exceeded() {
			return bytes > DEFAULT_MAX_BYTES;
		},
		finish<Details extends { truncation?: TruncationResult }>(
			empty: string,
			notices: string[],
			details: Details,
			afterBytes?: string,
		) {
			if (!lines) return textOutput<Details>(empty);
			const truncation = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			if (truncation.truncated) {
				// The caller stops at the first omitted row; these totals describe the observed prefix.
				truncation.totalLines = lines;
				truncation.totalBytes = bytes;
				details.truncation = truncation;
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
			}
			if (afterBytes) notices.push(afterBytes);
			return notices.length
				? textOutput(`${truncation.content}\n\n[${notices.join(". ")}]`, details)
				: textOutput<Details>(truncation.content);
		},
	};
}
