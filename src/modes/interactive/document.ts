import { type Component, type IncrementalComponent, isIncrementalComponent } from "@notagent-lite/tui";
import type { Transcript } from "../../ui/index.ts";

/** The fullscreen layout reads a leaf's height and indexes only the visible lines. */
export class ChatDocument implements IncrementalComponent {
	private readonly header: Component;
	private readonly transcript: Transcript;
	private readonly beforeFrame: () => void;
	private readonly firstVisibleRow: () => number;
	private readonly scrollbackBudget?: () => number;
	private replayPending = false;
	private rows: string[] = [];
	private headerHeight = 0;
	private width?: number;
	private previousHeader: readonly string[] = [];
	rowsCopied = 0;

	constructor(
		header: Component,
		transcript: Transcript,
		beforeFrame: () => void,
		firstVisibleRow: () => number,
		scrollbackBudget?: () => number,
	) {
		if (!isIncrementalComponent(transcript)) throw new Error("The transcript must support incremental rendering");
		this.header = header;
		this.transcript = transcript;
		this.beforeFrame = beforeFrame;
		this.firstVisibleRow = firstVisibleRow;
		this.scrollbackBudget = scrollbackBudget;
	}

	prepareReplay(): void {
		this.replayPending = true;
	}

	scrollbackChanges(): readonly { id: string; live: boolean; start: number; end: number }[] {
		return this.transcript.scrollbackChanges.map(({ id, live, start, end }) => ({
			id,
			live,
			start: this.headerHeight + start,
			end: this.headerHeight + end,
		}));
	}

	render(width: number): readonly string[] {
		if (this.scrollbackBudget) {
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
		if (this.replayPending && this.scrollbackBudget) {
			this.replayPending = false;
			this.transcript.replayRecent(width, this.scrollbackBudget());
		}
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
			return { settledRows: 0, tail };
		}
		const frame = this.transcript.renderIncremental(width);
		return { settledRows: header.length + frame.settledRows, tail: frame.tail };
	}

	invalidate(): void {
		this.width = undefined;
		this.header.invalidate();
		this.transcript.invalidate();
	}
}
