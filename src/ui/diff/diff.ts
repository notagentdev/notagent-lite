import { diffWords } from "diff";
import type { Theme } from "../../config/index.ts";
import { pluralize } from "../text/format.ts";
import { highlightCode } from "../theme/highlight.ts";

/** Beyond this many changes the marks no longer help, and the time to find them grows with their square. */
const MAX_WORD_CHANGES = 500;

type Span = readonly [start: number, end: number];

interface DiffLine {
	readonly prefix: string;
	/** The line number including its alignment spaces. */
	readonly lineNumber: string;
	readonly content: string;
}

// `+`, `-` or whitespace, the right-aligned line number, one separator, the content.
const DIFF_LINE = /^([+\-\s])(\s*\d*)\s(.*)$/;

/**
 * The rows of a display diff (`+12 text`, `-12 text`, ` 12 text`, elisions) in the dot style: context rows with
 * the line number in `toolDiffContext`, removed and added rows washed with `toolDiffRemovedBg` /
 * `toolDiffAddedBg` and their sign and number in `toolDiffRemoved` / `toolDiffAdded`. Content is highlighted in
 * `language`. When exactly one removed line pairs with one added line, the changed words get a stronger wash.
 * Washed rows leave their background open so padding that follows keeps the wash.
 */
export function renderDiffRows(theme: Theme, diff: string, language: string | undefined): string[] {
	const lines = diff.split("\n");
	const rows: string[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const parsed = parseDiffLine(line);
		if (parsed === undefined) {
			rows.push(`\x1b[0m${theme.fg("toolDiffContext", line)}\x1b[0m`);
			index++;
		} else if (parsed.prefix === "-") {
			const removed = collectRun(lines, index, "-");
			const added = collectRun(lines, index + removed.length, "+");
			index += removed.length + added.length;
			const [onlyRemoved] = removed;
			const [onlyAdded] = added;
			const [removedSpans, addedSpans] =
				removed.length === 1 && added.length === 1 && onlyRemoved && onlyAdded
					? changedSpans(onlyRemoved, onlyAdded)
					: [[], []];
			for (const entry of removed) rows.push(washedRow(theme, false, entry, removedSpans, language));
			for (const entry of added) rows.push(washedRow(theme, true, entry, addedSpans, language));
		} else if (parsed.prefix === "+") {
			rows.push(washedRow(theme, true, parsed, [], language));
			index++;
		} else {
			rows.push(contextRow(theme, parsed, language));
			index++;
		}
	}
	return rows;
}

/** A washed added row from already highlighted content: the `write` preview's look for new lines. */
export function washedAddedRow(theme: Theme, lineNumber: string, highlightedContent: string): string {
	const wash = lineWash(theme, true);
	return `${wash}${theme.fg("toolDiffAdded", `+${lineNumber}`)} ${highlightedContent}${wash}\x1b[39m`;
}

/** `Added N lines`, `Removed N lines` or `Added N lines, removed M lines` in `muted`; undefined for no changes. */
export function diffInfoLine(theme: Theme, added: number, removed: number): string | undefined {
	if (added === 0 && removed === 0) return undefined;
	const addedText = pluralize(added, "line", "lines");
	const removedText = pluralize(removed, "line", "lines");
	if (removed === 0) return theme.fg("muted", `Added ${addedText}`);
	if (added === 0) return theme.fg("muted", `Removed ${removedText}`);
	return theme.fg("muted", `Added ${addedText}, removed ${removedText}`);
}

function parseDiffLine(line: string): DiffLine | undefined {
	const match = DIFF_LINE.exec(line);
	if (match === null) return undefined;
	const [, prefix = "", lineNumber = "", content = ""] = match;
	return { prefix, lineNumber, content };
}

function collectRun(lines: readonly string[], start: number, prefix: string): DiffLine[] {
	const run: DiffLine[] = [];
	for (let index = start; index < lines.length; index++) {
		const parsed = parseDiffLine(lines[index] ?? "");
		if (parsed?.prefix !== prefix) break;
		run.push(parsed);
	}
	return run;
}

function contextRow(theme: Theme, line: DiffLine, language: string | undefined): string {
	return `\x1b[0m${theme.fg("toolDiffContext", ` ${line.lineNumber}`)} ${highlightLine(theme, line.content, language)}\x1b[0m`;
}

function washedRow(
	theme: Theme,
	added: boolean,
	line: DiffLine,
	spans: readonly Span[],
	language: string | undefined,
): string {
	const wash = lineWash(theme, added);
	const emphasis = emphasisStyle(theme, added);
	const code = emphasizeSpans(highlightLine(theme, line.content, language), spans, emphasis.open, emphasis.close);
	const sign = theme.fg(added ? "toolDiffAdded" : "toolDiffRemoved", `${added ? "+" : "-"}${line.lineNumber}`);
	return `${wash}${sign} ${code}${wash}\x1b[39m`;
}

function highlightLine(theme: Theme, content: string, language: string | undefined): string {
	const text = content.replace(/\t/g, "   ");
	if (language === undefined) return text;
	return highlightCode(theme, text, language)[0] ?? "";
}

function lineWash(theme: Theme, added: boolean): string {
	return theme.getBgAnsi(added ? "toolDiffAddedBg" : "toolDiffRemovedBg");
}

/**
 * The changed-word emphasis: the line wash blended 12 % toward the diff foreground, restoring the line wash
 * behind each span. Without RGB colours (256-colour mode) it is inverse video.
 */
function emphasisStyle(theme: Theme, added: boolean): { open: string; close: string } {
	const base = theme.getRgb(added ? "toolDiffAddedBg" : "toolDiffRemovedBg");
	const accent = theme.getRgb(added ? "toolDiffAdded" : "toolDiffRemoved");
	if (base === undefined || accent === undefined) return { open: "\x1b[7m", close: "\x1b[27m" };
	const blend = (from: number, to: number) => Math.floor(from + (to - from) * 0.12);
	return {
		open: `\x1b[48;2;${blend(base.r, accent.r)};${blend(base.g, accent.g)};${blend(base.b, accent.b)}m`,
		close: lineWash(theme, added),
	};
}

/** The visible character ranges of changed words on each side; the first change skips its leading whitespace. */
function changedSpans(removed: DiffLine, added: DiffLine): [Span[], Span[]] {
	const oldText = removed.content.replace(/\t/g, "   ");
	const newText = added.content.replace(/\t/g, "   ");
	const removedSpans: Span[] = [];
	const addedSpans: Span[] = [];
	/** The end of the compared part of the old text, in UTF-16 units and in characters. */
	let oldEnd = 0;
	let oldPosition = 0;
	const advance = (end: number) => {
		oldPosition += [...oldText.slice(oldEnd, end)].length;
		oldEnd = end;
	};
	let newPosition = 0;
	let firstRemoved = true;
	let firstAdded = true;
	for (const part of diffWords(oldText, newText, { maxEditLength: MAX_WORD_CHANGES }) ?? []) {
		const length = [...part.value].length;
		const leading = [...(/^\s*/.exec(part.value)?.[0] ?? "")].length;
		if (part.removed) {
			advance(oldText.indexOf(part.value, oldEnd));
			removedSpans.push([oldPosition + (firstRemoved ? leading : 0), oldPosition + length]);
			advance(oldEnd + part.value.length);
			firstRemoved = false;
		} else if (part.added) {
			const start = newPosition + (firstAdded ? leading : 0);
			firstAdded = false;
			newPosition += length;
			if (newPosition > start) addedSpans.push([start, newPosition]);
		} else {
			// A common part has the spaces of the new text, so only its other characters lead through the old one.
			let end = oldEnd;
			for (const character of part.value.replace(/\s/g, "")) end = oldText.indexOf(character, end) + character.length;
			advance(end);
			newPosition += length;
		}
	}
	return [removedSpans, addedSpans];
}

/** Wraps visible character ranges of a styled line in `open`, restoring `close` after each; escapes are kept. */
function emphasizeSpans(styled: string, spans: readonly Span[], open: string, close: string): string {
	if (spans.length === 0) return styled;
	let output = "";
	let visible = 0;
	let spanIndex = 0;
	let inSpan = false;
	const characters = [...styled];
	for (let index = 0; index < characters.length; index++) {
		const character = characters[index] ?? "";
		if (character === "\x1b") {
			let sequence = character;
			while (index + 1 < characters.length) {
				index++;
				const next = characters[index] ?? "";
				sequence += next;
				if (/[A-Za-z]/.test(next)) break;
			}
			output += sequence;
			continue;
		}
		const span = spans[spanIndex];
		if (span !== undefined && !inSpan && visible === span[0]) {
			output += open;
			inSpan = true;
		}
		if (span !== undefined && inSpan && visible === span[1]) {
			output += close;
			inSpan = false;
			spanIndex++;
			const following = spans[spanIndex];
			if (following !== undefined && visible === following[0]) {
				output += open;
				inSpan = true;
			}
		}
		output += character;
		visible++;
	}
	return inSpan ? output + close : output;
}
