import { type DefaultTextStyle, Markdown, type MarkdownOptions } from "@better-pi/tui";
import { appendRows, blankRow } from "../text/layout.ts";
import { getMarkdownTheme } from "../theme/component-themes.ts";
import type { Theme } from "../theme/theme.ts";
import { formatJsonAnswer, normalizeHeadings } from "./transform.ts";

/** How a markdown slot is drawn. */
export interface MarkdownStyle {
	readonly paddingX: number;
	/** Default text style; a style with a background disables paragraph chunking (its blank rows carry the background). */
	readonly defaultStyle?: (theme: Theme) => DefaultTextStyle;
	readonly options?: Pick<MarkdownOptions, "preserveOrderedListMarkers" | "preserveBackslashEscapes">;
	/** Assistant answers: a text that is exactly JSON is shown as a pretty-printed `json` block. */
	readonly jsonAnswers?: boolean;
}

/** Counters for tests and diagnostics: how often a markdown chunk was laid out. */
export interface MarkdownStats {
	chunkRenders: number;
}

interface Chunk {
	source: string;
	readonly markdown: Markdown;
	width?: number;
	lines?: readonly string[];
}

const STRUCTURAL_LINE_START = /^(?:[#\-*+>|<`~=]|\d+[.)]|\$\$|\\\[|\s)/;
/** Inline constructs that never reach past their paragraph: code spans and inline links or images. */
const SELF_CONTAINED_INLINE = /(`+)[\s\S]*?\1|!?\[[^[\]]*\]\([^()]*\)/g;
/** What is left that could depend on later text: reference links (`[x]`, `[x][y]`), tables, HTML. */
const STRUCTURAL_CHARACTERS = /[|<[\]]/;

/**
 * A markdown slot whose text grows while it streams. Completed plain paragraphs at the start of the text are
 * frozen into chunks of their own and never parsed again; only the open tail is re-parsed when text is appended.
 * A paragraph is frozen only when nothing in it can depend on later text (no block structure, no reference links,
 * tables or HTML; inline code and inline links are self-contained), so the chunked rendering is identical to
 * rendering the whole text at once.
 */
export class ChatMarkdown {
	readonly stats: MarkdownStats = { chunkRenders: 0 };
	private readonly style: MarkdownStyle;
	private theme: Theme | undefined;
	private chunks: Chunk[] = [];
	private committedPrefix = "";
	private tail: Chunk | undefined;

	constructor(style: MarkdownStyle) {
		this.style = style;
	}

	/** The rows of `text` at `width`; rows are padded to the width by the renderer. */
	render(theme: Theme, text: string, streaming: boolean, width: number): string[] {
		this.update(theme, text, streaming);
		const rows: string[] = [];
		for (const chunk of this.chunks) {
			appendRows(rows, this.renderChunk(chunk, width));
			rows.push(blankRow(width));
		}
		const tailRows = this.tail ? this.renderChunk(this.tail, width) : [];
		if (tailRows.length === 0) rows.pop();
		appendRows(rows, tailRows);
		return rows;
	}

	private update(theme: Theme, text: string, streaming: boolean): void {
		if (this.theme !== theme || !text.startsWith(this.committedPrefix)) this.reset(theme);
		const json = this.style.jsonAnswers ? formatJsonAnswer(text, streaming) : undefined;
		if (json !== undefined) {
			if (this.chunks.length > 0) this.reset(theme);
			this.setTail(theme, json);
			return;
		}
		if (!this.style.defaultStyle?.(theme).bgColor) this.commitParagraphs(theme, text);
		this.setTail(theme, text.slice(this.committedPrefix.length));
	}

	private reset(theme: Theme): void {
		this.theme = theme;
		this.chunks = [];
		this.committedPrefix = "";
		this.tail = undefined;
	}

	private commitParagraphs(theme: Theme, text: string): void {
		for (;;) {
			const start = this.committedPrefix.length;
			const end = text.indexOf("\n\n", start);
			if (end < 0) return;
			const paragraph = text.slice(start, end);
			if (!isPlainParagraph(paragraph)) return;
			let next = end + 2;
			while (text.charAt(next) === "\n") next++;
			this.chunks.push(this.createChunk(theme, paragraph));
			this.committedPrefix = text.slice(0, next);
		}
	}

	private setTail(theme: Theme, source: string): void {
		if (source.trim() === "") {
			this.tail = undefined;
		} else if (this.tail === undefined) {
			this.tail = this.createChunk(theme, source);
		} else if (this.tail.source !== source) {
			// Reusing the component keeps its cache of unchanged blocks.
			this.tail.markdown.setText(source);
			this.tail.source = source;
			this.tail.lines = undefined;
		}
	}

	private createChunk(theme: Theme, source: string): Chunk {
		const markdown = new Markdown(
			source,
			this.style.paddingX,
			0,
			getMarkdownTheme(theme),
			this.style.defaultStyle?.(theme),
			{
				...this.style.options,
				transform: normalizeHeadings,
				tableFallback: "records",
			},
		);
		return { source, markdown };
	}

	private renderChunk(chunk: Chunk, width: number): readonly string[] {
		if (chunk.lines === undefined || chunk.width !== width) {
			chunk.lines = chunk.markdown.render(width);
			chunk.width = width;
			this.stats.chunkRenders++;
		}
		return chunk.lines;
	}
}

/** A complete paragraph that renders the same alone as within the whole text. */
function isPlainParagraph(paragraph: string): boolean {
	if (paragraph.trim() === "" || STRUCTURAL_CHARACTERS.test(paragraph.replace(SELF_CONTAINED_INLINE, ""))) return false;
	return paragraph.split("\n").every((line) => !STRUCTURAL_LINE_START.test(line));
}
