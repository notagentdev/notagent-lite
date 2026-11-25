import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { deleteKittyImage, isImageLine } from "./terminal-image.ts";
import { type TUI, TuiBase, type TuiStopOptions } from "./tui.ts";
import { writeTerminalChunks } from "./terminal-output.ts";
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

function isTermuxSession(): boolean {
	return Boolean(process.env.TERMUX_VERSION);
}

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
		this.previousLines = state.previousLines.map((line) => (isImageLine(line) ? "" : this.stripLineReset(line)));
		this.kittyPlacements.length = 0;
		this.documentLines.length = 0;
		this.overlayStart = Infinity;
		this.invalidate();
		this.previousWidth = state.previousWidth;
		this.previousHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
	}

	protected override resetRenderState(): void {
		this.invalidate();
		// The first frame still starts at the shell cursor, even when it was requested as a full redraw.
		if (this.previousWidth === 0) return;
		this.previousWidth = -1;
		this.previousHeight = -1;
		this.cursorRow = 0;
		this.hardwareCursorRow = 0;
		this.maxLinesRendered = 0;
		this.previousViewportTop = 0;
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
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

	protected doRender(): void {
		if (this.stopped) return;
		const stats = { rowsFitted: 0, rowsDiffed: 0 };
		this.frameStats = stats;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		let viewportTop = this.previousViewportTop;
		if (heightChanged && viewportTop > 0) {
			viewportTop = Math.max(0, viewportTop + this.previousHeight - height);
		}
		let hardwareRow = this.hardwareCursorRow;
		const fit = (line: string): string => {
			if (!isImageLine(line)) stats.rowsFitted++;
			return this.fitLine(line, width);
		};

		const showHardwareCursor = this.getShowHardwareCursor();
		const { settledRows, tail } =
			this.previousWidth <= 0 || widthChanged || heightChanged || this.previousShowHardwareCursor !== showHardwareCursor
				? { settledRows: 0, tail: this.render(width) }
				: this.renderIncremental(width);
		const resolved = this.resolveFakeCursors(tail);
		for (let index = 0; index < resolved.length; index++) {
			this.documentLines[settledRows + index] = (resolved[index] ?? "").replace(OSC133_ZONE_PREFIX, "");
		}
		this.documentLines.length = settledRows + resolved.length;

		const overlay = this.hasOverlayEntries
			? this.compositeOverlayViewport(this.documentLines, width, height)
			: undefined;
		const overlayStart = overlay?.start ?? Infinity;
		const newLines: FrameRows = {
			length: overlay ? overlay.start + overlay.lines.length : this.documentLines.length,
			at: (row) => (overlay && row >= overlay.start ? overlay.lines[row - overlay.start] : this.documentLines[row]) ?? "",
		};
		const previousLength = this.previousLines.length;
		const startDiff = Math.min(settledRows, overlayStart, this.overlayStart);
		const unchangedPlacements = firstPlacementAtOrAfter(this.kittyPlacements, startDiff);
		const nextPlacements: KittyPlacement[] = [];
		for (let row = startDiff; row < newLines.length; row++) {
			const placement = parseKittyImageHeader(newLines.at(row));
			if (placement) nextPlacements.push({ row, ...placement });
		}

		const updateBaseline = (reset: boolean): void => {
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = hardwareRow;
			this.previousViewportTop = viewportTop;
			this.maxLinesRendered = reset ? newLines.length : Math.max(this.maxLinesRendered, newLines.length);
			const cursorPos = this.findCursorPosition(newLines.length, newLines.at, Math.max(viewportTop, newLines.length - height));
			this.positionHardwareCursor(cursorPos, newLines.length);
			for (let row = startDiff; row < newLines.length; row++) this.previousLines[row] = newLines.at(row);
			this.previousLines.length = newLines.length;
			this.kittyPlacements.length = unchangedPlacements;
			for (const placement of nextPlacements) this.kittyPlacements.push(placement);
			this.overlayStart = overlayStart;
			this.previousWidth = width;
			this.previousHeight = height;
			this.previousShowHardwareCursor = showHardwareCursor;
		};

		const fullRender = (reason: string, kind: "initial" | "visible" | "replay" | "reflow"): void => {
			this.fullRedrawCount++;
			const redrawLogDirectory = process.env.PI_TUI_DEBUG_REDRAW === "1" ? this.logDirectory : undefined;
			if (redrawLogDirectory !== undefined) {
				const logPath = path.join(redrawLogDirectory, "pi-tui-debug.log");
				const message = `[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})\n`;
				void fs.promises.mkdir(path.dirname(logPath), { recursive: true })
					.then(() => fs.promises.appendFile(logPath, message))
					.catch((error: unknown) => process.emitWarning(String(error)));
			}

			let start = 0;
			let position = "";
			let staleRows = 0;
			viewportTop = Math.max(0, newLines.length - height);
			if (kind === "reflow") start = viewportTop;
			if (kind === "replay" || kind === "reflow") {
				position = "\x1b[2J\x1b[H";
			} else if (kind === "visible") {
				start = viewportTop;
				if (this.previousViewportTop !== 0 || this.previousLines.length >= this.previousHeight) {
					// Once the document has filled the terminal, repaint the bottom viewport. A height
					// increase may have pulled pre-app shell lines back into the visible area above it.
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
				for (const placement of this.kittyPlacements) {
					for (const id of placement.ids) imageIds.add(id);
				}
			}
			const deletes = this.deleteKittyImages(imageIds);
			// A terminal can consume this transaction after the next frame has updated documentLines.
			const drawn = Array.from({ length: newLines.length - start }, (_, index) => newLines.at(start + index));
			const rows = this.fullRows({ length: drawn.length, at: (row) => drawn[row] ?? "" }, height, kind === "visible", fit);
			writeTerminalChunks(this.terminal, (function* () {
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
			})());
			hardwareRow = Math.max(start, newLines.length - 1);
			updateBaseline(kind !== "initial");
		};

		if (this.previousWidth === 0) {
			fullRender("first render", "initial");
			return;
		}
		if (this.previousWidth < 0) {
			fullRender("forced render", "replay");
			return;
		}
		if (widthChanged || (heightChanged && !isTermuxSession())) {
			fullRender("terminal geometry changed", widthChanged ? "reflow" : "visible");
			return;
		}
		if (this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {
			fullRender("clearOnShrink", "visible");
			return;
		}

		const dirty = Array.from({ length: Math.max(previousLength, newLines.length) - startDiff }, (_, index) => {
			const row = startDiff + index;
			stats.rowsDiffed++;
			return !this.sameOutput(this.previousLines[row], row < newLines.length ? newLines.at(row) : undefined);
		});
		const firstDirty = dirty.indexOf(true);
		if (firstDirty < 0) {
			updateBaseline(false);
			return;
		}

		const first = startDiff + firstDirty;
		let firstDraw = first;
		const previous: FrameRows = { length: previousLength, at: (row) => this.previousLines[row] ?? "" };
		const imageIds = new Set<number>();
		const markPlacement = (lines: FrameRows, placement: KittyPlacement, deleting: boolean): void => {
			if (placement.ids.length === 0 || placement.row + placement.rows <= first) return;
			const end = placement.row + this.getKittyImageReservedRows(lines, placement.row, placement.rows);
			if (end <= first) return;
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
		if (firstDraw < viewportTop || (previousLength > newLines.length && newLines.length <= viewportTop)) {
			// Terminal scrollback cannot be edited in place. Update just the drawable rows.
			fullRender("edit above viewport", "visible");
			return;
		}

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
			if (lastDrawn + 1 === row || (row === previousLength && previousLength > 0)) {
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
			if (reserved > 1) {
				if (row - viewportTop + reserved > height) {
					fullRender("Kitty placement would scroll", "replay");
					return;
				}
				output.push("\x1b[2K", "\r\n\x1b[2K".repeat(reserved - 1),
					`\x1b[${reserved - 1}A`, line, `\x1b[${reserved - 1}B`);
				row += reserved - 1;
				hardwareRow = row;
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
			moveTo(Math.max(0, newLines.length - 1));
		}
		output.push("\x1b[?2026l");
		if (process.env.PI_TUI_DEBUG === "1") {
			const dir = path.join(tmpdir(), "tui");
			const file = path.join(dir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const details = {
				firstChanged: first, viewportTop, height, hardwareRow,
				newLines: Array.from({ length: newLines.length }, (_, row) => newLines.at(row)),
				previousLines: [...this.previousLines],
			};
			void fs.promises.mkdir(dir, { recursive: true })
				.then(() => fs.promises.writeFile(file, JSON.stringify(details, null, 2)))
				.catch((error: unknown) => process.emitWarning(String(error)));
		}
		writeTerminalChunks(this.terminal, (function* () {
			for (const part of output) yield typeof part === "string" ? part : fit(part.line);
		})());
		updateBaseline(false);
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (!cursorPos || cursorPos.row < this.previousViewportTop ||
			cursorPos.row >= this.previousViewportTop + this.terminal.rows || cursorPos.row >= totalLines) {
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
