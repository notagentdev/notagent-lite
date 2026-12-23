import { writeOutputFile } from "../output/files.ts";
import { DEFAULT_MAX_BYTES, formatSize, sliceHead, sliceTail, truncateHead } from "../output/index.ts";
import type { TruncationResult } from "../types.ts";

export const SKIPPED_NOTICE = "Some files or directories could not be read and were skipped";

export function textOutput<Details>(text: string, details?: Details) {
	return { content: [{ type: "text" as const, text }], details };
}

export function searchOutput(compact = false) {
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
		async finish<Details extends { truncation?: TruncationResult }>(
			empty: string,
			notices: string[],
			details: Details,
			afterBytes?: string,
		) {
			if (!lines) return textOutput<Details>(notices.length ? `${empty}\n\n[${notices.join(". ")}]` : empty);
			const truncation = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			if (truncation.truncated) {
				// The caller stops at the first omitted row; these totals describe the observed prefix.
				truncation.totalLines = lines;
				truncation.totalBytes = bytes;
				details.truncation = truncation;
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
			}
			if (afterBytes) notices.push(afterBytes);
			const metadata = notices.length ? details : undefined;
			const result = truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "");
			if (!compact || (result.length <= 6144 && lines <= 48)) return textOutput<Details>(result, metadata);
			let file: string;
			try {
				file = await writeOutputFile("notagent-lite-search", ".txt", result);
			} catch (error) {
				return textOutput(`${result}\n[Could not save search preview: ${String(error)}]`, metadata);
			}
			const previewRows = result.split("\n");
			const head = sliceHead(previewRows.slice(0, 24).join("\n"), 3072);
			const tail = sliceTail(previewRows.slice(-24).join("\n"), 3072);
			return textOutput(`${head}\n[...]\n${tail}\n[Full result: ${file}]`, metadata);
		},
	};
}
