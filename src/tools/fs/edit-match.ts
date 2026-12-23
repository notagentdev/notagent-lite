import type { Edit } from "../types.ts";

interface Span {
	start: number;
	end: number;
}

interface Replacement extends Span {
	index: number;
	text: string;
}

export function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

function fold(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\u2018-\u201b]/g, "'")
		.replace(/[\u201c-\u201f]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

function fuzzyView(text: string) {
	const segmenter = new Intl.Segmenter();
	const lines = text.split("\n").map((original) => ({ original, normalized: fold(original).trimEnd() }));
	const offsets: Array<{ start: number; normalizedStart: number }> = [];
	let start = 0;
	let normalizedStart = 0;
	for (const { original, normalized } of lines) {
		offsets.push({ start, normalizedStart });
		start += original.length + 1;
		normalizedStart += normalized.length + 1;
	}

	function originalOffset(index: number, end: boolean): number {
		let low = 0;
		let high = offsets.length - 1;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			const entry = offsets[middle];
			if (entry && entry.normalizedStart <= index) low = middle;
			else high = middle - 1;
		}
		const offset = offsets[low];
		const line = lines[low];
		if (offset && line) {
			const column = index - offset.normalizedStart;
			const after = end ? 1 : 0;
			if (column === line.normalized.length) return offset.start + line.original.length + after;

			let position = 0;
			for (const { segment, index: originalColumn } of segmenter.segment(line.original)) {
				const next = position + fold(segment).length;
				if (!end && column === position) return offset.start + originalColumn;
				if (end && column + 1 === next) return offset.start + originalColumn + segment.length;
				if (column < next) break;
				position = next;
			}
		}
		throw new Error("Fuzzy match does not align with whole characters in the original file.");
	}

	return { text: lines.map(({ normalized }) => normalized).join("\n"), originalOffset };
}

function findUnique(text: string, anchor: string, path: string, index: number, count: number): number {
	const first = text.indexOf(anchor);
	if (first < 0) return first;
	let occurrences = 1;
	for (let next = text.indexOf(anchor, first + 1); next >= 0; next = text.indexOf(anchor, next + 1)) occurrences++;
	if (occurrences > 1) {
		const target = count === 1 ? "the text" : `edits[${index}]`;
		const requirement = count === 1 ? "The text must be unique." : "Each oldText must be unique.";
		throw new Error(
			`Found ${occurrences} occurrences of ${target} in ${path}. ${requirement} Please provide more context to make it unique.`,
		);
	}
	return first;
}

function splice(text: string, replacements: Replacement[]): string {
	const parts: string[] = [];
	let offset = 0;
	for (const replacement of replacements) {
		parts.push(text.slice(offset, replacement.start), replacement.text);
		offset = replacement.end;
	}
	parts.push(text.slice(offset));
	return parts.join("");
}

function spliceOriginal(original: string, replacements: Replacement[]): string {
	if (!original.includes("\r")) return splice(original, replacements);
	let shift = 0;
	let crlf = original.indexOf("\r\n");
	function originalOffset(index: number): number {
		while (crlf >= 0 && crlf - shift < index) {
			shift++;
			crlf = original.indexOf("\r\n", crlf + 2);
		}
		return index + shift;
	}
	const parts: string[] = [];
	let previous = 0;
	let endsWithCr = false;
	function append(part: string) {
		if (!part) return;
		if (endsWithCr && part.startsWith("\n")) parts.push("\n");
		parts.push(part);
		endsWithCr = part.endsWith("\r");
	}
	const hasLf = original.includes("\n");
	for (const replacement of replacements) {
		const start = originalOffset(replacement.start);
		let lf = original.indexOf("\n", start);
		if (lf < 0) lf = original.lastIndexOf("\n", start);
		const ending = !hasLf ? "\r" : original[lf - 1] === "\r" ? "\r\n" : "\n";
		append(original.slice(previous, start));
		append(replacement.text.replaceAll("\n", ending));
		previous = originalOffset(replacement.end);
	}
	append(original.slice(previous));
	return parts.join("");
}

export function matchEdits(original: string, edits: Edit[], path: string) {
	const base = normalizeLineEndings(original);
	let fuzzy: ReturnType<typeof fuzzyView> | undefined;
	const replacements = edits
		.map(({ oldText, newText }, index): Replacement => {
			const anchor = normalizeLineEndings(oldText);
			const label = edits.length === 1 ? "oldText" : `edits[${index}].oldText`;
			if (!anchor) throw new Error(`${label} must not be empty in ${path}.`);
			const text = normalizeLineEndings(newText);
			const exact = findUnique(base, anchor, path, index, edits.length);
			if (exact >= 0) return { start: exact, end: exact + anchor.length, text, index };
			const lines = fold(anchor).split("\n");
			const lastLine = lines.pop() ?? "";
			const head = lines.map((line) => `${line.trimEnd()}\n`).join("");
			let folded = head + lastLine;
			if (!folded.trimEnd()) throw new Error(`${label} must not be empty in ${path}.`);
			fuzzy ??= fuzzyView(base);
			let match = findUnique(fuzzy.text, folded, path, index, edits.length);
			if (match < 0 && lastLine !== lastLine.trimEnd()) {
				// Blanks at the end of the anchor may be missing in the file only where its line ends.
				folded = head + lastLine.trimEnd();
				match = findUnique(`${fuzzy.text}\n`, `${folded}\n`, path, index, edits.length);
			}
			if (match < 0) {
				const target = edits.length === 1 ? "the exact text" : `edits[${index}]`;
				const subject = edits.length === 1 ? "old text" : "oldText";
				throw new Error(
					`Could not find ${target} in ${path}. The ${subject} must match exactly including all whitespace and newlines.`,
				);
			}
			const start = fuzzy.originalOffset(match, false);
			const end = fuzzy.originalOffset(match + folded.length - 1, true);
			return { start, end, text, index };
		})
		.sort((a, b) => a.start - b.start);

	for (let i = 1; i < replacements.length; i++) {
		const previous = replacements[i - 1];
		const current = replacements[i];
		if (previous && current && previous.end > current.start) {
			throw new Error(
				`edits[${previous.index}] and edits[${current.index}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}
	const updated = splice(base, replacements);
	if (base === updated) {
		const reason =
			edits.length === 1
				? "The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected."
				: "The replacements produced identical content.";
		throw new Error(`No changes made to ${path}. ${reason}`);
	}
	return { base, updated, content: spliceOriginal(original, replacements) };
}
