import type { FoldAnalysis, IndexRange } from "../fold/index.ts";

/** Recomputed only on a structural projection rebuild. A fold already invalidates the suffix
 * after its range. A checkpoint already rewrites the retained conversation after its summary. */
export function prunableEntries(analysis: FoldAnalysis): Set<string> {
	const ranges: IndexRange[] = [];
	const add = (start: number, boundary: number) => {
		// Freeze the three newest assistant steps at the boundary so later appends cannot move the cutoff.
		let recent = 0;
		for (let i = boundary - 1; i >= start; i--) {
			const entry = analysis.branch[i];
			if (entry?.type === "message" && entry.message.role === "assistant" && ++recent === 3) {
				ranges.push({ start, end: i - 1 });
				return;
			}
		}
	};
	const checkpoint = analysis.branch[analysis.first - 1];
	if (checkpoint?.type === "compaction")
		add(analysis.indexOf(checkpoint.firstKeptEntryId) ?? analysis.first, analysis.first - 1);
	for (const fold of analysis.folds) {
		const at = analysis.indexOf(fold.id);
		if (at !== undefined) add(fold.end + 1, at);
	}
	const ids = new Set<string>();
	let through = -1;
	for (const range of ranges) {
		for (let i = Math.max(through + 1, range.start); i <= range.end; i++) {
			const entry = analysis.branch[i];
			if (entry?.type === "message" && entry.message.role === "toolResult" && !entry.message.isError) ids.add(entry.id);
		}
		through = Math.max(through, range.end);
	}
	return ids;
}
