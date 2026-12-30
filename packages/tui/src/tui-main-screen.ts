import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Terminal } from "./terminal.ts";
import { deleteKittyImage, isImageLine } from "./terminal-image.ts";
import { writeTerminalChunks } from "./terminal-output.ts";
import { type TUI, TuiBase, type TuiStopOptions } from "./tui.ts";
import { visibleWidth } from "./utils.ts";

/** OSC 133 prompt markers at the start of a rendered line. Fullscreen uses them for prompt navigation. */
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

const KITTY_SEQUENCE_PREFIX = "\x1b_G";
interface KittyImageHeader {
	ids: number[];
	rows: number;
}

function parseKittyImageHeader(line: string): KittyImageHeader | undefined {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return undefined;
	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return undefined;

	const ids: number[] = [];
	let rows = 1;
	for (const param of line.slice(paramsStart, paramsEnd).split(",")) {
		const [key, value] = param.split("=", 2);
		if (value === undefined) continue;
		const numberValue = Number(value);
		if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 0xffffffff) continue;
		if (key === "i") ids.push(numberValue);
		else if (key === "r") rows = numberValue;
	}
	return { ids, rows };
}

interface KittyPlacement extends KittyImageHeader {
	row: number;
}

interface FrameRows {
	length: number;
	at(row: number): string;
}

interface ScrollbackRange {
	start: number;
	end: number;
}

interface ScrollbackSource {
	/** Rows above the viewport that changed in this frame. `live`: their element was still running when they were last painted. */
	changes(): readonly (ScrollbackRange & { id: string; live: boolean })[];
	isSettled(id: string): boolean;
}

function firstPlacementAtOrAfter(placements: readonly KittyPlacement[], row: number): number {
	let left = 0;
	let right = placements.length;
	while (left < right) {
		const middle = Math.floor((left + right) / 2);
		const placement = placements[middle];
		if (placement && placement.row < row) left = middle + 1;
		else right = middle;
	}
	return left;
}

const RESIZE_DEBOUNCE_MS = 75;
const CLEAR_SCROLLBACK_AND_SCREEN = "\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[H";

export interface TuiMainScreenRenderState {
	previousLines: string[];
	previousWidth: number;
	previousHeight: number;
	cursorRow: number;
	hardwareCursorRow: number;
	maxLinesRendered: number;
	previousViewportTop: number;
}

/** Row work performed by the most recently emitted main-screen frame. */
export interface TuiMainScreenDebugStats {
	readonly rowsFitted: number;
	readonly rowsDiffed: number;
}

/** TUI implementation that renders into the terminal's main screen and scrollback. */
export class TuiMainScreen extends TuiBase implements TUI {
	readonly mode = "regular" as const;
	/** The emitted rows and the current desired rows can differ in native scrollback. */
	private previousLines: string[] = [];
	private readonly documentLines: string[] = [];
	private readonly kittyPlacements: KittyPlacement[] = [];
	private overlayStart = Infinity;
	private previousShowHardwareCursor = false;
	private frameStats = { rowsFitted: 0, rowsDiffed: 0 };
	private previousWidth = 0;
	private previousHeight = 0;
	private cursorRow = 0;
	private hardwareCursorRow = 0;
	private maxLinesRendered = 0;
	private previousViewportTop = 0;
	private readonly prepareReplay?: () => void;
	private readonly scrollbackSource?: ScrollbackSource;
	private readonly staleScrollback = new Map<string, ScrollbackRange>();
	private scrollbackDisplaced = false;
	private replayRequested = false;
	private initialHistoryPending = false;
	private resizeTimer?: NodeJS.Timeout;
	private observedWidth = 0;
	private observedHeight = 0;
	private resizePending = false;

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		prepareReplay?: () => void,
		scrollbackSource?: ScrollbackSource,
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.prepareReplay = prepareReplay;
		this.scrollbackSource = scrollbackSource;
	}

	get viewportTop(): number {
		return this.previousViewportTop;
	}

	get debugStats(): TuiMainScreenDebugStats {
		return { ...this.frameStats };
	}

	captureRenderState(): TuiMainScreenRenderState {
		return {
			previousLines: this.previousLines.map((line) => this.fitLine(line, this.previousWidth)),
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			cursorRow: this.cursorRow,
			hardwareCursorRow: this.hardwareCursorRow,
			maxLinesRendered: this.maxLinesRendered,
			previousViewportTop: this.previousViewportTop,
		};
	}

	restoreRenderState(state: TuiMainScreenRenderState): void {
		this.kittyPlacements.length = 0;
		this.previousLines = state.previousLines.map((line, row) => {
			if (!isImageLine(line)) return this.stripLineReset(line);
			const placement = parseKittyImageHeader(line);
			if (placement) this.kittyPlacements.push({ row, ...placement });
			// A restored placement must be cleared even when replaced by an empty row.
			return "\x1b[0m";
		});
		this.resetScrollbackRepair();
		this.documentLines.length = 0;
		this.overlayStart = Infinity;
		this.invalidate();
		this.cancelResize();
		this.previousWidth = this.observedWidth = state.previousWidth;
		this.previousHeight = this.observedHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
	}

	protected override resetRenderState(): void {
		this.invalidate();
		this.replayRequested = this.previousWidth !== 0;
	}

	/** Paint loaded history without clearing, even if startup chrome was painted first. */
	requestInitialHistoryReplay(): void {
		this.initialHistoryPending = true;
		this.requestRender();
	}

	/** Commit a pending resize before the application releases its final screen. */
	renderFinalFrame(): void {
		if (
			this.previousWidth !== 0 &&
			(this.resizePending ||
				Math.max(1, this.terminal.columns) !== this.previousWidth ||
				Math.max(1, this.terminal.rows) !== this.previousHeight)
		) {
			this.replayRequested = true;
		}
		this.renderNow();
	}

	private cancelResize(): void {
		clearTimeout(this.resizeTimer);
		this.resizeTimer = undefined;
		this.resizePending = false;
	}

	private scheduleResize(width: number, height: number): void {
		const changed = width !== this.observedWidth || height !== this.observedHeight;
		this.observedWidth = width;
		this.observedHeight = height;
		if (this.previousWidth === 0 || this.replayRequested) {
			this.cancelResize();
			return;
		}
		if (changed) {
			this.cancelResize();
			this.resizePending = true;
			this.resizeTimer = setTimeout(() => {
				this.resizeTimer = undefined;
				this.renderNow();
			}, RESIZE_DEBOUNCE_MS).unref();
		}
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
		// After a handoff, even a return to the old dimensions may need repair.
		this.replayRequested = options.preserveScreen === true && this.resizePending;
		this.cancelResize();
		this.observedWidth = this.previousWidth;
		this.observedHeight = this.previousHeight;
		if (options.preserveScreen || this.previousLines.length === 0) return;
		this.terminal.write(" ");
		const targetRow = this.previousLines.length;
		const lineDiff = targetRow - this.hardwareCursorRow;
		if (lineDiff > 0) this.terminal.write(`\x1b[${lineDiff}B`);
		else if (lineDiff < 0) this.terminal.write(`\x1b[${-lineDiff}A`);
		this.terminal.write("\r\n");
	}

	private deleteKittyImages(ids: Iterable<number>): string {
		let buffer = "";
		for (const id of ids) buffer += deleteKittyImage(id);
		return buffer;
	}

	private getKittyImageReservedRows(lines: FrameRows, index: number, rows: number): number {
		const maxRows = Math.min(rows, lines.length - index);
		let reservedRows = 1;
		while (reservedRows < maxRows) {
			const line = lines.at(index + reservedRows);
			if (isImageLine(line) || visibleWidth(line) > 0) break;
			reservedRows++;
		}
		return reservedRows;
	}

	private *fullRows(
		lines: FrameRows,
		height: number,
		clearRows: boolean,
		fit: (line: string) => string,
	): Generator<string> {
		for (let row = 0; row < lines.length; row++) {
			if (row > 0) yield "\r\n";
			if (clearRows) yield "\x1b[2K";
			const line = lines.at(row);
			const reserved = this.getKittyImageReservedRows(lines, row, parseKittyImageHeader(line)?.rows ?? 1);
			if (reserved > 1 && reserved <= height) {
				yield (clearRows ? "\r\n\x1b[2K" : "\r\n").repeat(reserved - 1);
				yield `\x1b[${reserved - 1}A`;
				yield line;
				yield `\x1b[${reserved - 1}B`;
				row += reserved - 1;
			} else {
				yield fit(line);
			}
		}
	}

	private settledScrollbackDiffers(source: ScrollbackSource, lines: FrameRows): boolean {
		for (const [id, { start, end }] of this.staleScrollback) {
			if (!source.isSettled(id)) continue;
			this.staleScrollback.delete(id);
			if (this.scrollbackDisplaced) return true;
			for (let row = start; row < end; row++) {
				if (!this.sameOutput(this.previousLines[row], row < lines.length ? lines.at(row) : undefined)) return true;
			}
		}
		return false;
	}

	private resetScrollbackRepair(): void {
		this.staleScrollback.clear();
		this.scrollbackDisplaced = false;
	}

	/** Marks the rows that running elements changed above the viewport. True when one of them settled with this edit. */
	private trackScrollbackChanges(source: ScrollbackSource, lines: FrameRows): boolean {
		let settled = false;
		for (const { id, live, start, end } of source.changes()) {
			// Only rows that an element painted while it was running are owed a repair.
			if (!live) continue;
			const limit = Math.min(end, this.previousViewportTop);
			for (let row = start; row < limit; row++) {
				if (this.sameOutput(this.previousLines[row], row < lines.length ? lines.at(row) : undefined)) continue;
				const previous = this.staleScrollback.get(id);
				this.staleScrollback.set(id, {
					start: Math.min(row, previous?.start ?? row),
					end: Math.max(limit, previous?.end ?? limit),
				});
				settled ||= source.isSettled(id);
				break;
			}
		}
		return settled;
	}

	protected doRender(repairScrollback = false): void {
		if (this.stopped) return;
		const stats = { rowsFitted: 0, rowsDiffed: 0 };
		this.frameStats = stats;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		this.scheduleResize(width, height);
		const resizing = this.resizeTimer !== undefined;
		const sizeChanged = width !== this.previousWidth || height !== this.previousHeight;
		const initial = this.previousWidth === 0;
		const replay = this.replayRequested || (this.resizePending && !resizing) || repairScrollback;
		const initialHistory = this.initialHistoryPending;
		this.replayRequested = false;
		this.initialHistoryPending = false;
		if (replay) this.resizePending = false;
		const preparingReplay = initial || replay || initialHistory;
		if (preparingReplay) {
			this.resetScrollbackRepair();
			this.prepareReplay?.();
		}
		// The pending resize rebuild will also repair any older rows changed during the drag.
		const scrollbackSource = preparingReplay || resizing ? undefined : this.scrollbackSource;
		let viewportTop = this.previousViewportTop;
		let hardwareRow = this.hardwareCursorRow;
		const fit = (line: string): string => {
			if (!isImageLine(line)) stats.rowsFitted++;
			return this.fitLine(line, width);
		};

		const showHardwareCursor = this.getShowHardwareCursor();
		const { settledRows, tail } =
			initial || replay || this.previousShowHardwareCursor !== showHardwareCursor
				? { settledRows: 0, tail: this.render(width) }
				: this.renderIncremental(width);
		const resolved = this.resolveFakeCursors(tail);
		let firstHistoryChange = Infinity;
		for (let index = 0; index < resolved.length; index++) {
			const row = settledRows + index;
			const line = (resolved[index] ?? "").replace(OSC133_ZONE_PREFIX, "");
			if (
				scrollbackSource &&
				row < viewportTop &&
				firstHistoryChange === Infinity &&
				!this.sameOutput(this.documentLines[row], line) &&
				!this.sameOutput(this.previousLines[row], line)
			)
				firstHistoryChange = row;
			this.documentLines[row] = line;
		}
		const documentLength = settledRows + resolved.length;
		if (documentLength < Math.min(this.documentLines.length, viewportTop))
			firstHistoryChange = Math.min(firstHistoryChange, documentLength);
		this.documentLines.length = documentLength;

		const overlay = this.hasOverlayEntries
			? this.compositeOverlayViewport(this.documentLines, width, height)
			: undefined;
		const overlayStart = overlay?.start ?? Infinity;
		const newLines: FrameRows = {
			length: overlay ? overlay.start + overlay.lines.length : this.documentLines.length,
			at: (row) =>
				(overlay && row >= overlay.start ? overlay.lines[row - overlay.start] : this.documentLines[row]) ?? "",
		};
		const previousLength = this.previousLines.length;
		const startDiff = Math.min(settledRows, overlayStart, this.overlayStart);
		if (scrollbackSource) {
			if (this.settledScrollbackDiffers(scrollbackSource, newLines)) {
				this.doRender(true);
				return;
			}
			if (firstHistoryChange < viewportTop && this.trackScrollbackChanges(scrollbackSource, newLines)) {
				this.doRender(true);
				return;
			}
		}
		const unchangedPlacements = firstPlacementAtOrAfter(this.kittyPlacements, startDiff);
		const nextPlacements: KittyPlacement[] = [];
		for (let row = startDiff; row < newLines.length; row++) {
			const placement = parseKittyImageHeader(newLines.at(row));
			if (placement) nextPlacements.push({ row, ...placement });
		}

		const updateBaseline = (reset: boolean, firstPainted = startDiff): void => {
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = hardwareRow;
			this.previousViewportTop = viewportTop;
			this.maxLinesRendered = reset ? newLines.length : Math.max(this.maxLinesRendered, newLines.length);
			const cursorPos = this.findCursorPosition(
				newLines.length,
				newLines.at,
				Math.max(viewportTop, newLines.length - height),
			);
			this.positionHardwareCursor(cursorPos, newLines.length);
			for (let row = firstPainted; row < newLines.length; row++) this.previousLines[row] = newLines.at(row);
			this.previousLines.length = Math.max(firstPainted, newLines.length);
			const placementStart = Math.max(startDiff, firstPainted);
			this.kittyPlacements.length = firstPlacementAtOrAfter(this.kittyPlacements, placementStart);
			for (const placement of nextPlacements) {
				if (placement.row >= placementStart) this.kittyPlacements.push(placement);
			}
			this.overlayStart = overlayStart;
			this.previousWidth = width;
			this.previousHeight = height;
			this.previousShowHardwareCursor = showHardwareCursor;
		};

		const fullRender = (reason: string, kind: "initial" | "startup" | "visible" | "replay"): void => {
			this.fullRedrawCount++;
			const redrawLogDirectory = process.env.PI_TUI_DEBUG_REDRAW === "1" ? this.logDirectory : undefined;
			if (redrawLogDirectory !== undefined) {
				const logPath = path.join(redrawLogDirectory, "pi-tui-debug.log");
				const message = `[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})\n`;
				void fs.promises
					.mkdir(path.dirname(logPath), { recursive: true })
					.then(() => fs.promises.appendFile(logPath, message))
					.catch((error: unknown) => process.emitWarning(String(error)));
			}

			let start = 0;
			let position = "";
			let staleRows = 0;
			viewportTop = Math.max(0, newLines.length - height);
			if (kind === "replay") {
				position = CLEAR_SCROLLBACK_AND_SCREEN;
			} else if (kind === "startup") {
				// Reuse the visible app origin without purging startup or shell history.
				const previousRows = Math.max(0, this.previousLines.length - this.previousViewportTop);
				const up = Math.max(0, Math.min(height - 1, this.hardwareCursorRow - this.previousViewportTop));
				position = up > 0 ? `\x1b[${up}A\r` : "\r";
				staleRows = Math.max(0, previousRows - newLines.length);
			} else if (kind === "visible") {
				start = viewportTop;
				if (this.previousViewportTop !== 0 || this.previousLines.length >= this.previousHeight) {
					// Once the document has filled the terminal, repaint the bottom viewport.
					const ownedRows = Math.min(height, Math.max(this.previousLines.length, newLines.length));
					const top = height - ownedRows;
					position = `\x1b[${top + 1};1H`;
					viewportTop = start - top;
					staleRows = ownedRows - (newLines.length - start);
				} else {
					// Short documents begin at the shell's cursor. Keep the rows above that origin.
					const up = Math.max(0, Math.min(height - 1, this.hardwareCursorRow - start));
					position = up > 0 ? `\x1b[${up}A\r` : "\r";
					staleRows = Math.max(0, Math.min(height, this.previousLines.length) - newLines.length);
				}
			}
			const imageIds = new Set<number>();
			if (kind !== "initial") {
				const firstImage =
					kind === "visible" ? firstPlacementAtOrAfter(this.kittyPlacements, this.previousViewportTop) : 0;
				for (const placement of this.kittyPlacements.slice(firstImage)) {
					for (const id of placement.ids) imageIds.add(id);
				}
			}
			const deletes = this.deleteKittyImages(imageIds);
			// A terminal can consume this transaction after the next frame has updated documentLines.
			const drawn = Array.from({ length: newLines.length - start }, (_, index) => newLines.at(start + index));
			const rows = this.fullRows(
				{ length: drawn.length, at: (row) => drawn[row] ?? "" },
				height,
				kind === "visible" || kind === "startup",
				fit,
			);
			writeTerminalChunks(
				this.terminal,
				(function* () {
					yield `\x1b[?2026h${deletes}${position}`;
					yield* rows;
					if (staleRows > 0) {
						const offset = newLines.length > 0 ? 1 : 0;
						for (let row = 0; row < staleRows; row++) {
							yield row > 0 || offset ? "\x1b[1B\r\x1b[2K" : "\r\x1b[2K";
						}
						const back = staleRows - 1 + offset;
						if (back > 0) yield `\x1b[${back}A`;
					}
					yield "\x1b[?2026l";
				})(),
			);
			hardwareRow = Math.max(start, newLines.length - 1);
			updateBaseline(kind !== "initial", kind === "visible" ? start : 0);
		};

		if (initial || replay) {
			fullRender(initial ? "first render" : "rebuild scrollback", initial ? "initial" : "replay");
			return;
		}
		if (resizing && sizeChanged) {
			fullRender("resize while scrollback rebuild is pending", "visible");
			return;
		}
		const clearOnShrink = this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries;
		// Moving the origin back would paint rows already held in native scrollback a second time.
		const repaintShrink = clearOnShrink && (viewportTop === 0 || newLines.length >= viewportTop + height);
		const dirty = Array.from({ length: Math.max(previousLength, newLines.length) - startDiff }, (_, index) => {
			const row = startDiff + index;
			stats.rowsDiffed++;
			return !this.sameOutput(this.previousLines[row], row < newLines.length ? newLines.at(row) : undefined);
		});
		const firstDirty = dirty.indexOf(true);
		if (firstDirty < 0) {
			if (repaintShrink) fullRender("clearOnShrink", "visible");
			else updateBaseline(false);
			return;
		}

		const first = startDiff + firstDirty;
		// Only a replay can replace a cursor or image anchored above the visible screen.
		if (!resizing && first < viewportTop && !initialHistory &&
			(this.previousShowHardwareCursor !== showHardwareCursor ||
				((this.overlayStart !== Infinity || overlayStart !== Infinity) &&
					(isImageLine(newLines.at(first)) || isImageLine(this.previousLines[first] ?? ""))))) {
			this.doRender(true);
			return;
		}
		const firstVisibleDirty = dirty.indexOf(true, Math.max(0, viewportTop - startDiff));
		const firstVisible = firstVisibleDirty < 0 ? Infinity : startDiff + firstVisibleDirty;
		let firstDraw = first;
		const previous: FrameRows = { length: previousLength, at: (row) => this.previousLines[row] ?? "" };
		const imageIds = new Set<number>();
		const markPlacement = (lines: FrameRows, placement: KittyPlacement, deleting: boolean): void => {
			if (placement.row < viewportTop || placement.ids.length === 0 || placement.row + placement.rows <= firstVisible)
				return;
			const end = placement.row + this.getKittyImageReservedRows(lines, placement.row, placement.rows);
			if (end <= firstVisible) return;
			firstDraw = Math.min(firstDraw, placement.row);
			dirty.fill(true, Math.max(0, placement.row - startDiff), end - startDiff);
			if (deleting) for (const id of placement.ids) imageIds.add(id);
		};
		// A reserved run contains no other image anchor, so only the preceding anchor can cross the diff boundary.
		const firstImage = Math.max(0, firstPlacementAtOrAfter(this.kittyPlacements, first) - 1);
		for (let index = firstImage; index < this.kittyPlacements.length; index++) {
			const placement = this.kittyPlacements[index];
			if (!placement) continue;
			markPlacement(previous, placement, true);
			if (index < unchangedPlacements) markPlacement(newLines, placement, false);
		}
		for (const placement of nextPlacements) markPlacement(newLines, placement, false);
		if (firstDraw < viewportTop && initialHistory) {
			fullRender("initial history after startup chrome", "startup");
			return;
		}

		if (
			newLines.length < viewportTop ||
			(newLines.length === viewportTop && !clearOnShrink) ||
			(!this.scrollbackSource && firstDraw < viewportTop && newLines.length < previousLength) ||
			(repaintShrink && firstDraw >= viewportTop)
		) {
			// A visible-only repaint after a large shrink can leave extra logical rows in native history.
			if (this.staleScrollback.size > 0 && newLines.length < viewportTop + height) this.scrollbackDisplaced = true;
			fullRender(clearOnShrink ? "clearOnShrink" : "edit above viewport", "visible");
			return;
		}

		// Keep the emitted prefix. Paint before appending, so newly scrolled rows
		// enter native history in order rather than being skipped by a viewport jump.
		const firstPainted = Math.max(viewportTop, Math.min(startDiff, firstDraw));
		firstDraw = Math.max(firstDraw, viewportTop);
		const output: (string | { line: string })[] = ["\x1b[?2026h", this.deleteKittyImages(imageIds)];
		const moveTo = (row: number): void => {
			const down = Math.min(row, viewportTop + height - 1) - hardwareRow;
			if (down > 0) output.push(`\x1b[${down}B`);
			if (down < 0) output.push(`\x1b[${-down}A`);
			const scroll = Math.max(0, row - viewportTop - height + 1);
			if (scroll > 0) output.push("\r\n".repeat(scroll));
			viewportTop += scroll;
			hardwareRow = row;
		};
		let lastDrawn = -2;
		for (let row = firstDraw; row < newLines.length; row++) {
			if (row >= startDiff && !dirty[row - startDiff]) continue;
			if (lastDrawn + 1 === row || (row === previousLength && previousLength > viewportTop)) {
				// A short document can start at the bottom of the shell's screen. LF
				// from the previous end advances correctly even when the origin is unknown.
				if (hardwareRow !== row - 1) moveTo(row - 1);
				output.push("\r\n");
				hardwareRow = row;
				viewportTop = Math.max(viewportTop, row - height + 1);
			} else {
				moveTo(row);
				output.push("\r");
			}
			const line = newLines.at(row);
			const reserved = this.getKittyImageReservedRows(newLines, row, parseKittyImageHeader(line)?.rows ?? 1);
			if (reserved > 1 && reserved <= height) {
				// Scroll the reservation into view first, then place the image without clearing history.
				output.push(
					"\x1b[2K",
					"\r\n\x1b[2K".repeat(reserved - 1),
					`\x1b[${reserved - 1}A`,
					line,
					`\x1b[${reserved - 1}B`,
				);
				row += reserved - 1;
				hardwareRow = row;
				viewportTop = Math.max(viewportTop, row - height + 1);
			} else {
				output.push("\x1b[2K", { line });
			}
			lastDrawn = row;
		}
		if (previousLength > newLines.length) {
			for (let row = newLines.length; row < previousLength; row++) {
				moveTo(row);
				output.push("\r\x1b[2K");
			}
			moveTo(Math.max(viewportTop, newLines.length - 1));
		}
		output.push("\x1b[?2026l");
		if (process.env.PI_TUI_DEBUG === "1") {
			const dir = path.join(tmpdir(), "tui");
			const file = path.join(dir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const details = {
				firstChanged: first,
				viewportTop,
				height,
				hardwareRow,
				newLines: Array.from({ length: newLines.length }, (_, row) => newLines.at(row)),
				previousLines: [...this.previousLines],
			};
			void fs.promises
				.mkdir(dir, { recursive: true })
				.then(() => fs.promises.writeFile(file, JSON.stringify(details, null, 2)))
				.catch((error: unknown) => process.emitWarning(String(error)));
		}
		writeTerminalChunks(
			this.terminal,
			(function* () {
				for (const part of output) yield typeof part === "string" ? part : fit(part.line);
			})(),
		);
		updateBaseline(false, firstPainted);
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (
			!cursorPos ||
			cursorPos.row < this.previousViewportTop ||
			cursorPos.row >= this.previousViewportTop + this.terminal.rows ||
			cursorPos.row >= totalLines
		) {
			this.terminal.hideCursor();
			return;
		}

		const targetRow = cursorPos.row;
		const targetCol = Math.max(0, Math.min(this.terminal.columns - 1, cursorPos.col));

		// Move cursor from current position to target
		const rowDelta = targetRow - this.hardwareCursorRow;
		let buffer = "";
		if (rowDelta > 0) {
			buffer += `\x1b[${rowDelta}B`; // Move down
		} else if (rowDelta < 0) {
			buffer += `\x1b[${-rowDelta}A`; // Move up
		}
		// Move to absolute column (1-indexed)
		buffer += `\x1b[${targetCol + 1}G`;

		if (buffer) {
			this.terminal.write(buffer);
		}

		this.hardwareCursorRow = targetRow;
		if (this.getShowHardwareCursor()) {
			this.terminal.showCursor();
		} else {
			this.terminal.hideCursor();
		}
	}
}
