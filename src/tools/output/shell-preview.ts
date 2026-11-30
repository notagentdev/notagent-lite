import { stripVTControlCharacters } from "node:util";

/** Only applied to oversized terminal output. */
export function compactShellText(text: string, maxLines: number): string {
	const visible: string[] = [];
	let previous: string | undefined;
	let repeats = 0;
	for (const row of stripVTControlCharacters(text).replaceAll("\r\n", "\n").split("\n")) {
		const line = row.slice(row.lastIndexOf("\r") + 1);
		if (line === previous) {
			repeats++;
			continue;
		}
		if (repeats) visible.push(`[previous line repeated ${repeats} more times]`);
		visible.push(line);
		previous = line;
		repeats = 0;
	}
	if (repeats) visible.push(`[previous line repeated ${repeats} more times]`);
	if (visible.length <= maxLines) return visible.join("\n");
	const head = Math.floor((maxLines - 1) / 2);
	return [...visible.slice(0, head), "[... lines omitted ...]", ...visible.slice(-(maxLines - head - 1))].join("\n");
}
