import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type DefaultTextStyle, Markdown, type MarkdownOptions, Marked } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { appendRows, blankRow } from "../text/layout.ts";
import { getMarkdownTheme } from "../theme/component-themes.ts";
import { openStreamingFence, type StreamingFence } from "./streaming-fence.ts";
import { formatJsonAnswer, normalizeHeadings } from "./transform.ts";

interface LinkSettings {
	readonly cwd: string;
	readonly showLinkUrls?: boolean;
	readonly homeDir?: string;
}
export function resolveLinkUrl(href: string, settings: LinkSettings): string | undefined {
	if (/[\x00-\x1f\x7f-\x9f]/.test(href)) return undefined;
	if (/^(https?|mailto|file):/i.test(href)) return href;
	let path = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
	if (!path) return undefined;
	try {
		path = decodeURIComponent(path);
	} catch {
		/* A literal percent is valid in a filename. */
	}
	const absolute =
		path.startsWith("~/") && settings.homeDir ? resolve(settings.homeDir, path.slice(2)) : resolve(settings.cwd, path);
	return existsSync(absolute) ? pathToFileURL(absolute).href : undefined;
}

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
	/** Source characters laid out in changed or newly committed chunks. */
	sourceCharacters: number;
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
	readonly stats: MarkdownStats = { chunkRenders: 0, sourceCharacters: 0 };
	private readonly style: MarkdownStyle;
	private theme: Theme | undefined;
	private chunks: Chunk[] = [];
	private committedPrefix = "";
	private tail: Chunk | undefined;
	private fence?: StreamingFence;
	private fencePrefix?: Chunk;
	private fenceBase?: number;
	private previousFenceText = "";
	private frameWidth?: number;
	private renderedChunks = 0;
	private settledRows = 0;
	private rows: string[] = [];

	private readonly links?: LinkSettings;
	private showUrls?: boolean;
	private cwd?: string;
	constructor(style: MarkdownStyle, links?: LinkSettings) {
		this.links = links;
		this.style = style;
	}

	/** The rows at this width, valid until the next render of this slot. */
	render(theme: Theme, text: string, streaming: boolean, width: number): string[] {
		return [...this.renderRows(theme, text, streaming, width)];
	}

	renderRows(theme: Theme, text: string, streaming: boolean, width: number): readonly string[] {
		this.update(theme, text, streaming);
		if (width !== this.frameWidth) {
			this.frameWidth = width;
			this.renderedChunks = this.settledRows = 0;
			this.rows.length = 0;
			this.fenceBase = undefined;
		}
		if (!this.fence || this.renderedChunks < this.chunks.length) this.rows.length = this.settledRows;
		const previousRenderedChunks = this.renderedChunks;
		while (this.renderedChunks < this.chunks.length) {
			const chunk = this.chunks[this.renderedChunks++];
			if (!chunk) break;
			appendRows(this.rows, this.renderChunk(chunk, width));
			this.rows.push(blankRow(width));
		}
		if (!this.fence || this.renderedChunks !== previousRenderedChunks) this.settledRows = this.rows.length;
		if (this.fence) {
			if (this.fenceBase === undefined) {
				this.rows.length = this.settledRows;
				if (this.fencePrefix) {
					appendRows(this.rows, this.renderChunk(this.fencePrefix, width));
					this.rows.push(blankRow(width));
				}
				this.fenceBase = this.rows.length;
			}
			const characters = this.fence.render(this.rows, this.fenceBase, width, this.style.paddingX, theme);
			if (characters) {
				this.stats.chunkRenders++;
				this.stats.sourceCharacters += characters;
			}
			return this.rows;
		}
		const tailRows = this.tail ? this.renderChunk(this.tail, width) : [];
		if (tailRows.length === 0 && this.rows.length > 0) return this.rows.slice(0, -1);
		appendRows(this.rows, tailRows);
		return this.rows;
	}

	private update(theme: Theme, text: string, streaming: boolean): void {
		if (
			this.theme !== theme ||
			!text.startsWith(this.committedPrefix) ||
			this.links?.showLinkUrls !== this.showUrls ||
			this.links?.cwd !== this.cwd
		) {
			this.showUrls = this.links?.showLinkUrls;
			this.cwd = this.links?.cwd;
			this.reset(theme);
		}
		if (this.fence && (!streaming || !text.startsWith(this.previousFenceText))) this.fence = undefined;
		if (this.fence?.update(text)) {
			this.previousFenceText = text;
			return;
		}
		this.fence = undefined;
		this.fencePrefix = undefined;
		this.fenceBase = undefined;
		this.previousFenceText = "";
		const json = this.style.jsonAnswers ? formatJsonAnswer(text, streaming) : undefined;
		if (json !== undefined) {
			if (this.chunks.length > 0) this.reset(theme);
			this.setTail(theme, json);
			return;
		}
		if (!this.style.defaultStyle?.(theme).bgColor) this.commitParagraphs(theme, text, streaming);
		if (this.fence) return;
		const start = this.committedPrefix.length;
		if (streaming && !this.style.defaultStyle?.(theme).bgColor) {
			const offset = trailingFenceOffset(text.slice(start));
			if (offset !== undefined && this.startFence(text, start + offset)) {
				const prefix = text.slice(start, start + offset).trimEnd();
				if (prefix) this.fencePrefix = this.createChunk(theme, prefix);
				return;
			}
		}
		this.setTail(theme, text.slice(start));
	}

	private reset(theme: Theme): void {
		this.theme = theme;
		this.chunks = [];
		this.committedPrefix = "";
		this.tail = undefined;
		this.fence = undefined;
		this.fencePrefix = undefined;
		this.fenceBase = undefined;
		this.previousFenceText = "";
		this.rows = [];
		this.renderedChunks = this.settledRows = 0;
	}

	private commitParagraphs(theme: Theme, text: string, streaming: boolean): void {
		for (;;) {
			const start = this.committedPrefix.length;
			if (streaming && this.startFence(text, start)) return;
			const end = closedBlock(text, start);
			if (end === undefined) return;
			const paragraph = text.slice(start, end);
			let next = end + 2;
			while (text.charAt(next) === "\n") next++;
			this.chunks.push(this.createChunk(theme, paragraph));
			this.committedPrefix = text.slice(0, next);
		}
	}

	private startFence(text: string, start: number): boolean {
		const fence = openStreamingFence(text, start);
		if (!fence?.update(text)) return false;
		this.fence = fence;
		this.previousFenceText = text;
		this.tail = undefined;
		return true;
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
		const links = this.links;
		const markdown = new Markdown(
			source,
			this.style.paddingX,
			0,
			{
				...getMarkdownTheme(theme),
				showLinkUrls: this.showUrls,
				resolveLink: links ? (href) => resolveLinkUrl(href, links) : undefined,
			},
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
			this.stats.sourceCharacters += chunk.source.length;
		}
		return chunk.lines;
	}
}

/** Check block ownership once before caching a fence after a structural prefix. */
function trailingFenceOffset(source: string): number | undefined {
	if (!/\n\n {0,3}(?:`{3,}|~{3,})/.test(source)) return;
	const token = new Marked().lexer(source).at(-1);
	if (token?.type !== "code" || !source.endsWith(token.raw)) return;
	const offset = source.length - token.raw.length;
	if (offset && source.slice(offset - 2, offset) === "\n\n") return offset;
}

/** A complete paragraph that renders the same alone as within the whole text. */
function isPlainParagraph(paragraph: string): boolean {
	if (paragraph.trim() === "" || STRUCTURAL_CHARACTERS.test(paragraph.replace(SELF_CONTAINED_INLINE, ""))) return false;
	return paragraph.split("\n").every((line) => !STRUCTURAL_LINE_START.test(line));
}

/** Fences are independent once their closing delimiter and following blank row have arrived. */
function closedBlock(text: string, start: number): number | undefined {
	const blank = text.indexOf("\n\n", start);
	if (blank < 0) return undefined;
	const headerEnd = text.indexOf("\n", start);
	const opening = /^( {0,3})(`{3,}|~{3,})[^\n]*$/.exec(text.slice(start, headerEnd));
	const marker = opening?.[2];
	if (marker) {
		const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \t]*\n\n`, "gm");
		closing.lastIndex = headerEnd + 1;
		const match = closing.exec(text);
		return match ? text.indexOf("\n", match.index) : undefined;
	}
	const paragraph = text.slice(start, blank);
	if (isPlainParagraph(paragraph)) return blank;
	// A simple list can terminate safely at an unindented, non-list paragraph. Keep mixed blocks and
	// reference markup together so that later definitions can still affect the open tail.
	const next = /^\n+([^\n]+)/.exec(text.slice(blank))?.[1];
	const listLine = /^(?:[-*+] |\d+[.)] )(.+)$/;
	const isSimpleList = paragraph.split("\n").every((line) => {
		const content = listLine.exec(line)?.[1];
		return content !== undefined && isPlainParagraph(content);
	});
	return isSimpleList && next && isPlainParagraph(next) ? blank : undefined;
}
