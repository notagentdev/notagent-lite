import { createTwoFilesPatch, diffLines, FILE_HEADERS_ONLY } from "diff";
import type { EditToolDetails } from "../types.ts";

export function editDiff(path: string, oldText: string, newText: string): EditToolDetails {
	const context = 4;
	const width = String(Math.max(oldText.split("\n").length, newText.split("\n").length)).length;
	const parts = diffLines(oldText, newText);
	const rows: string[] = [];
	let oldLine = 1;
	let newLine = 1;
	let firstChangedLine: number | undefined;

	function append(prefix: string, line: number, text: string) {
		rows.push(`${prefix}${String(line).padStart(width, " ")} ${text}`);
	}

	for (const [index, part] of parts.entries()) {
		const lines = part.value.split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (part.added || part.removed) {
			firstChangedLine ??= newLine;
			for (const line of lines) {
				if (part.added) append("+", newLine++, line);
				else append("-", oldLine++, line);
			}
			continue;
		}
		const leading = index > 0 ? Math.min(lines.length, context) : 0;
		const trailing = index < parts.length - 1 ? Math.min(lines.length - leading, context) : 0;
		for (const line of lines.slice(0, leading)) append(" ", oldLine++, line);
		const skipped = lines.length - leading - trailing;
		if (skipped > 0) {
			rows.push(` ${" ".repeat(width)} ...`);
			oldLine += skipped;
		}
		for (const line of lines.slice(lines.length - trailing)) append(" ", oldLine++, line);
		newLine += lines.length;
	}
	const patch = createTwoFilesPatch(path, path, oldText, newText, undefined, undefined, {
		context,
		headerOptions: FILE_HEADERS_ONLY,
	});
	return { diff: rows.join("\n"), patch, firstChangedLine };
}

/** Added preview rows for a write, excluding trailing empty lines. */
export function writePreviewLines(content: string): string[] {
	const lines = content.split(/\r?\n/);
	while (lines.at(-1) === "") lines.pop();
	return lines;
}
