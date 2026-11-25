import { visibleWidth, wrapTextWithAnsi } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { highlightCode } from "../theme/highlight.ts";

export function openStreamingFence(text: string, start: number): StreamingFence | undefined {
	const end = text.indexOf("\n", start);
	if (end < 0) return undefined;
	const header = text.slice(start, end);
	const match = /^( {0,3})(`{3,}|~{3,})([^\r]*)\r?$/.exec(header);
	const marker = match?.[2];
	const info = match?.[3]?.trim() ?? "";
	if (!marker || (marker.startsWith("`") && info.includes("`"))) return undefined;
	return new StreamingFence(end + 1, marker, info, match?.[1]?.length ?? 0);
}

/** Complete source lines and their layout are retained while the top-level fence is open. */
export class StreamingFence {
	private readonly start: number;
	private readonly marker: string;
	private readonly info: string;
	private readonly stripIndent?: RegExp;
	private readonly language?: string;
	private readonly closing: RegExp;
	private readonly lines: string[] = [];
	private cursor: number;
	private rendered = 0;
	private stableRows?: number;
	private width?: number;
	private tail = "";
	private renderedTail?: string;

	constructor(start: number, marker: string, info: string, indent: number) {
		this.start = this.cursor = start;
		this.marker = marker;
		this.info = info;
		this.stripIndent = indent ? new RegExp(`^ {1,${indent}}`) : undefined;
		this.language = info.split(/\s+/, 1)[0] || undefined;
		this.closing = new RegExp(`^ {0,3}${marker.charAt(0)}{${marker.length},}[ \t]*\r?$`);
	}

	update(text: string): boolean {
		let end = text.indexOf("\n", this.cursor);
		while (end !== -1) {
			const line = text.slice(this.cursor, end);
			if (this.closing.test(line)) return false;
			this.lines.push(line);
			this.cursor = end + 1;
			end = text.indexOf("\n", this.cursor);
		}
		this.tail = text.slice(this.cursor);
		return !this.closing.test(this.tail);
	}

	render(rows: string[], base: number, width: number, paddingX: number, theme: Theme): number {
		if (this.width === width && this.rendered === this.lines.length && this.renderedTail === this.tail) return 0;
		const padding = Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const margin = " ".repeat(padding);
		const contentWidth = Math.max(1, width - padding * 2);
		const append = (line: string, indentWidth = 0) => {
			const indent = " ".repeat(Math.min(indentWidth, contentWidth - 1));
			for (const row of wrapTextWithAnsi(line, contentWidth - indent.length)) {
				const padded = margin + indent + row + margin;
				rows.push(padded + " ".repeat(Math.max(0, width - visibleWidth(padded))));
			}
		};
		const appendCode = (raw: string) => {
			const expanded = raw.replace(/\r$/, "").replace(/\t/g, "   ");
			const line = this.stripIndent ? expanded.replace(this.stripIndent, "") : expanded;
			const highlighted = highlightCode(theme, line, this.language);
			append(highlighted[0] ?? "", 2);
		};
		let characters = 0;
		if (this.width !== width || this.stableRows === undefined) {
			rows.length = base;
			append(theme.fg("mdCodeBlockBorder", `\`\`\`${this.info}`));
			this.rendered = 0;
			this.stableRows = rows.length;
			this.width = width;
			characters += this.start;
		}
		rows.length = this.stableRows;
		while (this.rendered < this.lines.length) {
			const line = this.lines[this.rendered++] ?? "";
			appendCode(line);
			characters += line.length + 1;
		}
		this.stableRows = rows.length;
		const partialDelimiter =
			this.tail.length < this.marker.length && this.marker.startsWith(this.tail) && !this.stripIndent;
		if ((!partialDelimiter && this.tail) || this.lines.length === 0) appendCode(partialDelimiter ? "" : this.tail);
		append(theme.fg("mdCodeBlockBorder", "```"));
		this.renderedTail = this.tail;
		return characters + this.tail.length;
	}
}
