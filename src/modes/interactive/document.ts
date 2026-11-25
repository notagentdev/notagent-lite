import { type Component, type IncrementalComponent, isIncrementalComponent } from "@notagent-lite/tui";
import type { Transcript } from "../../ui/index.ts";

/** The fullscreen layout reads a leaf's height and indexes only the visible lines. */
export class ChatDocument implements IncrementalComponent {
	private readonly header: Component;
	private readonly transcript: Transcript;
	private readonly beforeFrame: () => void;
	private readonly firstVisibleRow: () => number;
	private readonly fullscreen: boolean;
	private rows: string[] = [];
	private headerHeight = 0;
	private transcriptHeight = 0;
	private width?: number;
	private previousHeader: readonly string[] = [];
	rowsCopied = 0;

	constructor(
		header: Component,
		transcript: Transcript,
		beforeFrame: () => void,
		firstVisibleRow: () => number,
		fullscreen: boolean,
	) {
		if (!isIncrementalComponent(transcript)) throw new Error("The transcript must support incremental rendering");
		this.header = header;
		this.transcript = transcript;
		this.beforeFrame = beforeFrame;
		this.firstVisibleRow = firstVisibleRow;
		this.fullscreen = fullscreen;
	}

	get rowCount(): number {
		return this.headerHeight + this.transcriptHeight;
	}

	render(width: number): readonly string[] {
		if (!this.fullscreen) {
			this.width = undefined;
			return this.renderIncremental(width).tail;
		}
		const { settledRows, tail } = this.renderIncremental(width);
		if (settledRows === 0) this.rows = [];
		else this.rows.length = settledRows;
		for (const line of tail) this.rows.push(line);
		this.rowsCopied += tail.length;
		return this.rows;
	}

	renderIncremental(width: number): { settledRows: number; tail: readonly string[] } {
		this.beforeFrame();
		const header = this.header.render(width);
		const headerMatches =
			width === this.width &&
			header.length === this.previousHeader.length &&
			header.every((line, index) => line === this.previousHeader[index]);
		this.transcript.setFirstVisibleRow(Math.max(0, this.firstVisibleRow() - header.length));
		this.headerHeight = header.length;
		this.previousHeader = header;
		this.width = width;
		if (!headerMatches) {
			const tail = [...header, ...this.transcript.render(width)];
			this.transcriptHeight = tail.length - header.length;
			return { settledRows: 0, tail };
		}
		const frame = this.transcript.renderIncremental(width);
		this.transcriptHeight = frame.settledRows + frame.tail.length;
		return { settledRows: header.length + frame.settledRows, tail: frame.tail };
	}

	invalidate(): void {
		this.width = undefined;
		this.header.invalidate();
		this.transcript.invalidate();
	}
}
