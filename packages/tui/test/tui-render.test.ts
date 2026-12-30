import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { Image } from "../src/components/image.ts";
import { Input } from "../src/components/input.ts";
import { VStack } from "../src/components/v-stack.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	deleteKittyImage,
	encodeKitty,
	getMaxKittyImageRows,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import { type Component, Container, CURSOR_MARKER, renderFakeCursor, type TUI } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class InputComponent extends TestComponent {
	renderCount = 0;

	override render(width: number): string[] {
		this.renderCount += 1;
		return super.render(width);
	}

	handleInput(data: string): void {
		this.lines = [data];
	}
}

const CLEAR_SCROLLBACK = "\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[H";
const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

class BoundedWriteTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function settleResize(tui: TUI, terminal: VirtualTerminal): Promise<void> {
	tui.renderNow();
	await delay(90);
	await terminal.flush();
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function getCellItalic(terminal: VirtualTerminal, row: number, col: number): number {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell.isItalic();
}

describe("TUI render scheduling", () => {
	it("renders keyboard input without waiting for a throttled frame", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputComponent();
		component.lines = ["initial"];
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		tui.renderNow();
		const renderCountBeforeInput = component.renderCount;

		// Queue a normal throttled render first. Keyboard input should preempt it.
		component.lines = ["pending"];
		tui.requestRender();
		terminal.sendInput("first");
		terminal.sendInput("second");
		terminal.sendInput("typed");
		await new Promise<void>((resolve) => process.nextTick(resolve));

		assert.strictEqual(component.renderCount, renderCountBeforeInput + 1);
		assert.deepStrictEqual(component.lines, ["typed"]);
		tui.stop();
	});

	it("spaces out content frames by twice their median cost", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		// Five 40 ms frames make the interval 80 ms, measured from the start of the last frame.
		assert.ok(frameAt - lastFrameStart >= 75, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("does not space out frames after a single slow frame", async () => {
		// The median of the last five costs is 2 ms; their average would make the interval about 70 ms.
		const { tui, component, lastFrameStart } = startSlowTui([160, 2, 2, 2, 2]);

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 50, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("renders a view change at the minimum interval after expensive frames", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `view frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("lets a view change preempt a content frame waiting for its longer interval", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		await new Promise<void>((resolve) => process.nextTick(resolve));
		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});
});

/** A component whose render takes `costMs` of wall time and records when each render started. */
class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		const end = performance.now() + this.costMs;
		while (performance.now() < end) {}
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

/** Start a TUI whose last frames took `costs` ms each, by default five frames of 40 ms. */
function startSlowTui(costs = [40, 40, 40, 40, 40]): {
	tui: ViewChangeTui;
	component: SlowComponent;
	lastFrameStart: number;
} {
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent();
	component.lines = ["initial"];
	tui.addChild(component);
	tui.start();
	for (const cost of costs) {
		component.costMs = cost;
		tui.renderNow();
	}
	component.costMs = 0;
	return { tui, component, lastFrameStart: component.renderStarts.at(-1)! };
}

async function waitForRenderOf(component: SlowComponent): Promise<number> {
	const count = component.renderStarts.length;
	while (component.renderStarts.length === count) await new Promise((resolve) => setTimeout(resolve, 1));
	return component.renderStarts.at(-1)!;
}

describe("TUI debug logging", () => {
	it("writes redraw logs to the provided directory", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-tui-log-"));
		try {
			await withEnv({ PI_TUI_DEBUG_REDRAW: "1" }, async () => {
				const terminal = new VirtualTerminal(40, 10);
				const tui: TUI = new TuiMainScreen(terminal, undefined, logDir);
				const component = new TestComponent();
				tui.addChild(component);
				component.lines = ["test"];
				tui.start();
				await terminal.waitForRender();

				const log = join(logDir, "pi-tui-debug.log");
				const deadline = Date.now() + 1000;
				let contents = "";
				while (Date.now() < deadline) {
					if (existsSync(log)) contents = readFileSync(log, "utf8");
					if (contents.includes("fullRender: first render")) break;
					await delay(5);
				}
				assert.match(contents, /fullRender: first render/);
				tui.stop();
			});
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});
});

describe("TUI bounded render output", () => {
	it("does not write duplicate cursor markers to the terminal", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: terminals may render the payload of a leaked APC marker.
		component.lines = [`\x1b[31m界🙂\x1b[0m${CURSOR_MARKER} world${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("\x1b[31m界🙂\x1b[0m world"), "visible styled text should be preserved");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[5G"), "the first marker should keep the cursor at visible column 4");
	});

	it("does not write cursor markers from other visible or scrollback lines", () => {
		const terminal = new BoundedWriteTerminal();
		terminal.rows = 2;
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: cursor extraction must not leave markers on other rendered lines.
		component.lines = [`offscreen${CURSOR_MARKER}`, `a${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("offscreen"), "full renders should preserve scrollback content");
		assert.ok(output.includes("a"), "full renders should preserve other visible lines");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[10G"), "the bottom visible marker should determine the cursor column");
	});

	it("splits a large full render without changing its output", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = [kittyLine, kittyLine];
		tui.addChild(component);

		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(
			terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS),
			"each terminal write should stay below the configured limit",
		);
		assert.strictEqual(
			terminal.writes.join(""),
			`\x1b[?2026h${kittyLine}\r\n${kittyLine}\x1b[?2026l`,
			"chunking must preserve the synchronized render output",
		);
	});

	it("splits large differential updates without a full redraw", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["before"];
		tui.renderNow();
		terminal.writes.length = 0;

		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = ["before", kittyLine, kittyLine];
		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS));
		const output = terminal.writes.join("");
		assert.ok(output.startsWith("\x1b[?2026h"));
		assert.ok(output.endsWith("\x1b[?2026l"));
		assert.ok(!output.includes("\x1b[2J"), "the update should stay on the differential render path");
	});
});

describe("TUI OSC 133 markers", () => {
	it("does not write OSC 133 prompt markers to the terminal", () => {
		// Terminals read 133;A as a new shell prompt and drop the OSC 7501 program status.
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["\x1b]133;A\x07prompt", "\x1b]133;B\x07\x1b]133;C\x07output"];
		tui.renderNow();
		component.lines = [...component.lines, "\x1b]133;A\x1b\\reply", "\x1b]133;B\x1b\\\x1b]133;C\x1b\\done"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(!output.includes("\x1b]133;"), "regular mode must not emit OSC 133 markers");
		for (const text of ["prompt", "output", "reply", "done"]) assert.ok(output.includes(text));
	});
});

/** Set each environment variable to `value`, returning a function that restores the previous state. */
describe("TUI regular screen row accounting", () => {
	it("clips initial, changed and forced rows without shifting their neighbors and clamps the cursor", async () => {
		const terminal = new LoggingVirtualTerminal(5, 4);
		const tui = new TuiMainScreen(terminal, true);
		const component = new TestComponent();
		component.lines = [`123456${CURSOR_MARKER}`, "b"];
		tui.addChild(component);
		tui.start();
		try {
			await terminal.waitForRender();
			assert.deepEqual(terminal.getViewport(), ["12345", "b", "", ""]);
			assert.match(terminal.getWrites(), /\x1b\[5G/);
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[[6-9]G/);
			component.lines = ["short", "界界界"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["short", "界界", "", ""]);
			component.lines = ["abcdef", "b"];
			tui.renderNow(true);
			assert.deepEqual(await terminal.flushAndGetViewport(), ["abcde", "b", "", ""]);
		} finally {
			tui.stop();
		}
	});

	it("repositions between dirty runs and appends and clears rows without rewriting the middle", async () => {
		const terminal = new LoggingVirtualTerminal(20, 6);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["old head", "keep first", "keep second", "old tail", ""];
		tui.addChild(component);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.clearWrites();
			component.lines = ["new head", "keep first", "keep second", "new tail", "", "appended"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), component.lines);
			assert.doesNotMatch(terminal.getWrites(), /keep first|keep second/);
			component.lines = component.lines.slice(0, 4);
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), [...component.lines, "", ""]);
		} finally {
			tui.stop();
		}
	});

	it("keeps text above a first frame requested as a full redraw", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		terminal.write("previous shell output\r\n");
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["first app frame"];
		tui.addChild(component);
		tui.requestRender(true);
		tui.start();
		tui.renderNow();
		try {
			await terminal.flush();
			assert.deepEqual(terminal.getViewport().slice(0, 2), ["previous shell output", "first app frame"]);
			assert.ok(!terminal.getWrites().includes("\x1b[2J"));
		} finally {
			tui.stop();
		}
	});

	it("clears the shell’s pre-existing scrollback on width and height changes", async () => {
		const terminal = new LoggingVirtualTerminal(5, 4);
		terminal.write("prior\r\nshell\r\nfill1\r\nfill2\r\nfill3\r\n");
		await terminal.flush();
		assert.deepEqual(terminal.getScrollBuffer().slice(0, 2), ["prior", "shell"]);
		assert.ok(!terminal.getViewport().some((line) => line === "prior" || line === "shell"));
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["app-0", "app-1", "app-2", "app-3", "app-4"];
		tui.addChild(component);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.clearWrites();
			for (const [width, height] of [
				[5, 5],
				[7, 5],
				[7, 6],
				[7, 4],
				[5, 4],
			]) {
				terminal.resize(width, height);
				await settleResize(tui, terminal);
				assert.deepEqual(terminal.getScrollBuffer().filter(Boolean), component.lines);
				assert.deepEqual(
					terminal.getViewport().slice(0, Math.min(height, component.lines.length)),
					component.lines.slice(-height),
				);
			}
			assert.equal(terminal.getWrites().split(CLEAR_SCROLLBACK).length - 1, 5);
			terminal.clearWrites();
			component.lines = [...component.lines, "app-5"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["app-2", "app-3", "app-4", "app-5"]);
			assert.equal(tui.debugStats.rowsFitted, 1);
			assert.doesNotMatch(terminal.getWrites(), /app-[0-4]|\x1b\[3J/);
		} finally {
			tui.stop();
		}
	});

	// The fork clips wide output even when a diagnostic directory is unwritable.
	it("clips wide lines when the crash dump cannot be written", async () => {
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		// A regular file where the log directory should be makes the dump fail to write.
		const logDirectory = join(crashDir, "not-a-directory");
		writeFileSync(logDirectory, "");
		try {
			const terminal = new VirtualTerminal(40, 10);
			let terminalStops = 0;
			const stopTerminal = terminal.stop.bind(terminal);
			terminal.stop = () => {
				terminalStops++;
				stopTerminal();
			};
			const tui: TUI = new TuiMainScreen(terminal, false, logDirectory);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["ok"];
			tui.start();
			await terminal.waitForRender();

			component.lines = ["ok", "x".repeat(60)];
			tui.renderNow();
			assert.strictEqual((await terminal.flushAndGetViewport())[1], "x".repeat(40));
			assert.equal(terminalStops, 0);
			tui.stop();
		} finally {
			rmSync(crashDir, { recursive: true, force: true });
		}
	});
});

describe("TUI Kitty image cleanup", () => {
	it("clears reserved Kitty image rows before drawing appended image placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(
				writes.includes(`\x1b[2K\r\n\x1b[2K\x1b[1A${imageSequence}\x1b[1B`),
				"reserved rows should be cleared before the image placement is drawn",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[2K`),
				"reserved row clears must not run after the image placement is drawn",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("places a Kitty image taller than the viewport once without clearing scrollback", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 2);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			component.lines = ["before", ...image.render(40), "after"];
			tui.requestRender();
			await terminal.waitForRender();

			assert.equal(tui.fullRedraws, redrawsBeforeImage);
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[[23]J/);
			const imageSequence = image.render(40)[0];
			assert.ok(imageSequence);
			assert.equal(terminal.getWrites().split(imageSequence).length - 1, 1);
			terminal.clearWrites();
			tui.renderNow();
			assert.doesNotMatch(terminal.getWrites(), /\x1b_G|\x1b\[[23]J/);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("scrolls Kitty reservations into view before drawing without rebuilding history", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.equal(tui.fullRedraws, redrawsBeforeImage);
			assert.doesNotMatch(writes, /\x1b\[[23]J/);
			assert.ok(
				writes.includes(`\r\n\x1b[2K\r\n\x1b[2K\x1b[2A${imageSequence}\x1b[2B`),
				"the placement should be drawn after scrolling and clearing its reserved rows",
			);
			assert.deepEqual(terminal.getScrollBuffer(), ["l0", "l1", "l2", "l3", "l4", "", "", "", "after"]);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[0m`),
				"full redraw must not write reserved padding rows after drawing the placement",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("does not use cursor-up placement for Kitty images taller than the viewport", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6 },
				{ widthPx: 60, heightPx: 60 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			assert.ok(imageLines.length > terminal.rows, "test image should exceed the viewport height");

			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes(imageSequence), "image placement should be drawn");
			assert.ok(
				!writes.includes(`\x1b[${imageLines.length - 1}A${imageSequence}`),
				"taller-than-viewport images must keep the #4461 first-row placement path",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("deletes changed image ids before drawing moved placements", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const oldImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 42, moveCursor: false });
		component.lines = ["top", oldImage];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		const newImage = encodeKitty("BBBB", { columns: 2, rows: 1, imageId: 42, moveCursor: false });
		component.lines = [newImage, ""];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(42));
		const drawIndex = writes.indexOf(newImage);
		assert.ok(deleteIndex >= 0, "changed old image should be deleted");
		assert.ok(drawIndex >= 0, "new image should be drawn");
		assert.ok(deleteIndex < drawIndex, "old image must be deleted before the new placement is drawn");

		tui.stop();
	});

	it("redraws image lines when an earlier reserved image row changes", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const image = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 88, moveCursor: false });
		component.lines = ["", image];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["covered", image];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(88));
		const drawIndex = writes.indexOf(image);
		assert.ok(deleteIndex >= 0, "image should be deleted when a reserved row changes");
		assert.ok(drawIndex >= 0, "unchanged image line should be redrawn after deleting the placement");
		assert.ok(deleteIndex < drawIndex, "old placement must be deleted before the image line is redrawn");
		assert.ok(!writes.includes("\x1b[2J"), "reserved row changes should not force a full redraw");

		tui.stop();
	});

	it("deletes previously rendered image ids during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = [encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 77, moveCursor: false })];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["plain text"];
		tui.requestRender(true);
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(77));
		const clearIndex = writes.indexOf("\x1b[2J");
		assert.ok(deleteIndex >= 0, "previous image should be deleted during full redraw");
		assert.ok(clearIndex >= 0, "full redraw should clear the screen");
		assert.ok(deleteIndex < clearIndex, "old image should be deleted before the screen is cleared");

		tui.stop();
	});
});

class IncrementalTestComponent extends TestComponent {
	fullRenders = 0;
	private previous: readonly string[] = [];
	private width = 0;

	override render(width: number): string[] {
		this.fullRenders++;
		this.previous = this.lines;
		this.width = width;
		return this.lines;
	}

	renderIncremental(width: number): { settledRows: number; tail: readonly string[] } {
		let settledRows = 0;
		if (this.width === width) {
			while (settledRows < this.lines.length && this.previous[settledRows] === this.lines[settledRows]) {
				settledRows++;
			}
		}
		this.previous = this.lines;
		this.width = width;
		return { settledRows, tail: this.lines.slice(settledRows) };
	}

	override invalidate(): void {
		this.width = 0;
	}
}

describe("TUI incremental rendering", () => {
	it("a frame with unchanged rows measures no row widths", () => {
		const tui = new TuiMainScreen(new BoundedWriteTerminal());
		const component = new TestComponent();
		component.lines = ["界".repeat(100), "● status"];
		tui.addChild(component);
		tui.renderNow();
		assert.deepEqual(tui.debugStats, { rowsFitted: 2, rowsDiffed: 0 });

		tui.renderNow();
		assert.deepEqual(tui.debugStats, { rowsFitted: 0, rowsDiffed: 0 });

		component.lines = [component.lines[0], "● done"];
		tui.renderNow();
		assert.deepEqual(tui.debugStats, { rowsFitted: 1, rowsDiffed: 2 });
	});

	it("per-frame row work is independent of document length", () => {
		for (const length of [1_000, 30_000]) {
			const tui = new TuiMainScreen(new BoundedWriteTerminal());
			const header = new TestComponent();
			header.lines = ["header"];
			const transcript = new IncrementalTestComponent();
			transcript.lines = Array.from({ length }, (_, row) => `row ${row} 界`);
			// Model a finalized transcript that can report the prefix in constant time.
			transcript.renderIncremental = () => ({ settledRows: length, tail: [] });
			const status = new TestComponent();
			status.lines = ["working"];
			const nested = new Container();
			nested.addChild(header);
			tui.addChild(new VStack([nested, transcript]));
			tui.addChild(status);
			tui.renderNow();

			status.lines = ["done"];
			tui.renderNow();
			assert.deepEqual(tui.debugStats, { rowsFitted: 1, rowsDiffed: 1 });
			assert.equal(transcript.fullRenders, 1);
		}
	});

	it("redraws a settled Kitty anchor when a reserved tail row changes", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const transcript = new IncrementalTestComponent();
		const image = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 92, moveCursor: false });
		transcript.lines = ["before", image, ""];
		tui.addChild(transcript);
		tui.renderNow();

		terminal.writes.length = 0;
		transcript.lines = ["before", image, "covered"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.indexOf(deleteKittyImage(92)) >= 0);
		assert.ok(output.indexOf(deleteKittyImage(92)) < output.indexOf(image));
		assert.doesNotMatch(output, /before|\x1b\[2J/);
		assert.deepEqual(tui.debugStats, { rowsFitted: 1, rowsDiffed: 1 });
	});

	it("appends, shrinks, resizes and replays an incremental child", async () => {
		const terminal = new LoggingVirtualTerminal(20, 4);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true);
		const transcript = new IncrementalTestComponent();
		const status = new TestComponent();
		transcript.lines = ["one", "two", "three", "four"];
		status.lines = ["ready"];
		tui.addChild(transcript);
		tui.addChild(status);
		tui.start();
		try {
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["two", "three", "four", "ready"]);

			transcript.lines = [...transcript.lines, "five"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["three", "four", "five", "ready"]);

			transcript.lines = ["one", "two"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["ready", "", "", ""]);
			assert.deepEqual(terminal.getScrollBuffer().filter(Boolean), ["one", "two", "ready"]);

			const fullRenders = transcript.fullRenders;
			terminal.resize(12, 4);
			await settleResize(tui, terminal);
			assert.deepEqual(await terminal.flushAndGetViewport(), ["one", "two", "ready", ""]);
			assert.equal(transcript.fullRenders, fullRenders + 2);

			terminal.clearWrites();
			transcript.lines = ["one", "two", "three", "four", "five"];
			tui.renderNow(true);
			assert.deepEqual(await terminal.flushAndGetViewport(), ["three", "four", "five", "ready"]);
			assert.equal(transcript.fullRenders, fullRenders + 3);
			assert.match(terminal.getWrites(), /one.*two/s);
		} finally {
			tui.stop();
		}
	});
});

describe("TUI scrollback repair", () => {
	for (const change of [
		"streaming",
		"append-only",
		"resize",
		"reverted",
		"settled-only",
		"final-edit",
		"parallel",
	] as const) {
		it(`repairs scrollback only when a settled element still differs (${change})`, async () => {
			const terminal = new LoggingVirtualTerminal(32, 4);
			const component = new TestComponent();
			const settled = new Set<string>();
			const changes: { id: string; live: boolean; start: number; end: number }[] = [];
			const tui = new TuiMainScreen(terminal, undefined, undefined, () => undefined, {
				changes: () => changes,
				isSettled: (id) => settled.has(id),
			});
			const clears = () => terminal.getWrites().split(CLEAR_SCROLLBACK).length - 1;
			component.lines = Array.from({ length: 12 }, (_, row) => `Row ${row}`);
			tui.addChild(component);
			tui.start();
			try {
				tui.renderNow();
				for (let delta = 0; change !== "settled-only" && delta < 4; delta++) {
					const editsHistory = change !== "append-only" && change !== "final-edit";
					const lines = [...component.lines, `Appended ${delta}`];
					if (editsHistory) {
						lines[1] = `Earlier edit ${delta}`;
						changes[0] = { id: "stream", live: true, start: 1, end: 2 };
					}
					component.lines = lines;
					tui.renderNow();
					assert.equal(clears(), 0);
					assert.deepEqual(await terminal.flushAndGetViewport(), component.lines.slice(-4));
					assert.equal(terminal.getScrollBuffer()[1], "Row 1");
				}
				if (change === "resize") {
					terminal.resize(30, 4);
					tui.renderNow();
					settled.add("stream");
					assert.equal(clears(), 0);
					await settleResize(tui, terminal);
					assert.equal(clears(), 1);
				}
				if (change === "reverted") component.lines = component.lines.with(1, "Row 1");
				if (change === "final-edit") {
					component.lines = component.lines.with(1, "Final edit");
					changes[0] = { id: "stream", live: true, start: 1, end: 2 };
				}
				if (change === "parallel") {
					component.lines = component.lines.with(5, "Other tool edit");
					changes.push({ id: "other", live: true, start: 5, end: 6 });
					settled.add("unrelated");
					tui.renderNow();
					assert.equal(clears(), 0);
					component.lines = component.lines.with(1, "Row 1");
					changes.pop();
					settled.add("stream");
					tui.renderNow();
					assert.equal(clears(), 0);
				}
				settled.add(change === "parallel" ? "other" : "stream");
				tui.renderNow();
				await terminal.flush();
				const emitted = component.lines;
				assert.equal(clears(), ["streaming", "resize", "parallel", "final-edit"].includes(change) ? 1 : 0);
				assert.deepEqual(terminal.getScrollBuffer(), emitted);
				settled.add("stream");
				const afterRepair = clears();
				tui.renderNow();
				assert.equal(clears(), afterRepair);
				terminal.clearWrites();
				component.lines = [...component.lines, "After settlement"];
				tui.renderNow();
				await terminal.flush();
				assert.deepEqual(terminal.getScrollBuffer(), [...emitted, "After settlement"]);
				assert.doesNotMatch(terminal.getWrites(), /Row 0|\x1b\[3J/);
			} finally {
				tui.stop();
			}
		});
	}

	it("repaints visible edits to settled elements without repairing their native history", async () => {
		const terminal = new LoggingVirtualTerminal(32, 4);
		const component = new TestComponent();
		const tui = new TuiMainScreen(terminal, undefined, undefined, undefined, {
			changes: () => [{ id: "finished-tool", live: false, start: 1, end: 12 }],
			isSettled: () => true,
		});
		component.lines = Array.from({ length: 12 }, (_, row) => `Row ${row}`);
		tui.addChild(component);
		tui.start();
		try {
			tui.renderNow();
			for (let update = 1; update <= 4; update++) {
				component.lines = component.lines.with(1, `History ${update}`).with(11, `Visible ${update}`);
				tui.renderNow();
				assert.deepEqual(await terminal.flushAndGetViewport(), component.lines.slice(-4));
				assert.equal(terminal.getScrollBuffer()[1], "Row 1");
			}
			await terminal.waitForRender();
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[3J/);
		} finally {
			tui.stop();
		}
	});

	it("repairs extra scrolled rows after a streaming element shrinks past the viewport", async () => {
		const terminal = new LoggingVirtualTerminal(32, 4);
		const component = new TestComponent();
		let settled = false;
		const tui = new TuiMainScreen(terminal, undefined, undefined, () => undefined, {
			changes: () => [{ id: "stream", live: true, start: 0, end: 12 }],
			isSettled: () => settled,
		});
		component.lines = Array.from({ length: 12 }, (_, row) => `Row ${row}`);
		tui.addChild(component);
		tui.start();
		try {
			tui.renderNow();
			component.lines = ["Shortened", "Second", "Third"];
			tui.renderNow();
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[3J/);
			assert.deepEqual(await terminal.flushAndGetViewport(), [...component.lines, ""]);
			settled = true;
			tui.renderNow();
			assert.equal(terminal.getWrites().split(CLEAR_SCROLLBACK).length - 1, 1);
			await terminal.flush();
			assert.deepEqual(terminal.getScrollBuffer().filter(Boolean), component.lines);
		} finally {
			tui.stop();
		}
	});
});

describe("TUI resize handling", () => {
	it("narrowing a reflowing terminal with a short document leaves only the current frame", async () => {
		const terminal = new LoggingVirtualTerminal(20, 10);
		terminal.write("shell-0\r\nshell-1\r\nshell-2\r\n");
		await terminal.flush();
		const tui = new TuiMainScreen(terminal);
		tui.addChild({
			render: (width) => Array.from({ length: 4 }, (_, row) => `doc-${row}`.padEnd(width)),
			invalidate() {},
		});
		tui.start();
		try {
			tui.renderNow();
			await terminal.flush();
			terminal.clearWrites();
			terminal.resize(14, 10);
			await settleResize(tui, terminal);
			assert.deepEqual(
				(await terminal.flushAndGetViewport()).map((line) => line.trimEnd()),
				["doc-0", "doc-1", "doc-2", "doc-3", "", "", "", "", "", ""],
			);
			assert.ok(terminal.getWrites().includes(CLEAR_SCROLLBACK));
			assert.ok(!terminal.getScrollBuffer().some((line) => line.startsWith("shell")));
		} finally {
			tui.stop();
		}
	});

	it("triggers full re-render when terminal height changes", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.start();
			await terminal.waitForRender();

			const initialRedraws = tui.fullRedraws;

			// Resize height
			terminal.resize(40, 15);
			await settleResize(tui, terminal);

			// Should have triggered a full redraw
			assert.ok(tui.fullRedraws > initialRedraws, "Height change should trigger full redraw");

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Line 0"), "Content preserved after height change");

			tui.stop();
		});
	});

	it("also rebuilds after a height change in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			try {
				tui.renderNow();
				terminal.clearWrites();
				terminal.resize(40, 8);
				await settleResize(tui, terminal);
				assert.ok(terminal.getWrites().includes(CLEAR_SCROLLBACK));
				assert.deepEqual(terminal.getViewport(), component.lines.slice(-8));
			} finally {
				tui.stop();
			}
		});
	});

	it("replays one prepared tail at the final size of a resize burst and keeps overlays live", async () => {
		const terminal = new LoggingVirtualTerminal(42, 4);
		const history = Array.from({ length: 14 }, (_, index) => `entry-${index}`);
		const tui = new TuiMainScreen(terminal, undefined, undefined, () => {
			component.lines = history.slice(-6).map((line) => `${line} at ${terminal.columns}`);
		});
		const component = new IncrementalTestComponent();
		tui.addChild(component);
		tui.start();
		try {
			tui.renderNow();
			await terminal.flush();
			assert.ok(!terminal.getWrites().includes(CLEAR_SCROLLBACK));
			const overlay = new TestComponent();
			overlay.lines = ["dialog"];
			const handle = tui.showOverlay(overlay, { width: 6, anchor: "bottom-right" });
			terminal.clearWrites();
			for (const [width, height] of [
				[36, 4],
				[30, 5],
				[26, 4],
			]) {
				terminal.resize(width, height);
				component.lines = component.lines.with(4, `streamed at ${width}`);
				tui.renderNow();
			}
			assert.match(terminal.getWrites(), /streamed at 26/);
			component.lines = component.lines.with(4, "streamed between resizes");
			tui.renderNow();
			assert.ok(!terminal.getWrites().includes(CLEAR_SCROLLBACK));
			const duringResize = await terminal.flushAndGetViewport();
			assert.ok(duringResize.includes("streamed between resizes"));
			assert.ok(duringResize.at(-1)?.endsWith("dialog"));
			await delay(90);
			await terminal.flush();
			assert.equal(terminal.getWrites().split(CLEAR_SCROLLBACK).length - 1, 1);
			assert.deepEqual(
				terminal.getScrollBuffer().slice(0, 5),
				history.slice(-6, -1).map((line) => `${line} at 26`),
			);
			assert.ok(terminal.getViewport().at(-1)?.endsWith("dialog"));
			handle.hide();
			tui.renderNow();
			assert.deepEqual(
				await terminal.flushAndGetViewport(),
				history.slice(-4).map((line) => `${line} at 26`),
			);
			assert.equal(tui.debugStats.rowsFitted, 1);
		} finally {
			tui.stop();
		}
	});

	it("keeps shell scrollback when loaded history replaces startup chrome that has already scrolled", async () => {
		const terminal = new LoggingVirtualTerminal(40, 3);
		terminal.write("previous shell output\r\n");
		await terminal.flush();
		const component = new TestComponent();
		component.lines = ["startup-0", "startup-1", "startup-2", "startup-3", "editor"];
		const tui = new TuiMainScreen(terminal);
		tui.addChild(component);
		tui.start();
		try {
			tui.renderNow();
			await terminal.flush();
			component.lines = ["loaded-0", "loaded-1", "loaded-2", "editor"];
			tui.requestInitialHistoryReplay();
			tui.renderNow();
			await terminal.flush();
			assert.ok(terminal.getScrollBuffer().includes("previous shell output"));
			assert.deepEqual(terminal.getScrollBuffer().slice(-4), component.lines);
			assert.ok(!terminal.getWrites().includes(CLEAR_SCROLLBACK));
		} finally {
			tui.stop();
		}
	});

	it("commits the pending size in a final frame and cancels its unreferenced timer at stop", async (context) => {
		const realSetTimeout = globalThis.setTimeout;
		const resizeTimers: NodeJS.Timeout[] = [];
		context.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
			const timer = realSetTimeout(callback, ms);
			if (ms === 75) resizeTimers.push(timer);
			return timer;
		});
		const clear = context.mock.method(globalThis, "clearTimeout");
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["final output"];
		tui.addChild(component);
		tui.start();
		tui.renderNow();
		terminal.resize(30, 10);
		tui.renderNow();
		terminal.clearWrites();
		tui.renderFinalFrame();
		assert.ok(terminal.getWrites().includes(CLEAR_SCROLLBACK));
		terminal.resize(24, 8);
		tui.renderNow();
		const pending = resizeTimers.at(-1);
		assert.equal(pending?.hasRef(), false);
		tui.stop({ preserveScreen: true });
		assert.ok(clear.mock.calls.some(({ arguments: [timer] }) => timer === pending));
		assert.deepEqual((await terminal.flushAndGetViewport()).slice(0, 1), ["final output"]);
	});

	it("triggers full re-render when terminal width changes", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Resize width
		terminal.resize(60, 10);
		await settleResize(tui, terminal);

		// Should have triggered a full redraw
		assert.ok(tui.fullRedraws > initialRedraws, "Width change should trigger full redraw");

		tui.stop();
	});
});

describe("TUI content shrinkage", () => {
	it("clears freed viewport rows in place when the settled document has scrolled", async () => {
		const terminal = new LoggingVirtualTerminal(30, 6);
		const tui = new TuiMainScreen(terminal, undefined, undefined, undefined, {
			changes: () => [],
			isSettled: () => true,
		});
		const transcript = new TestComponent();
		const dock = new TestComponent();
		transcript.lines = Array.from({ length: 12 }, (_, row) => `Row ${row}`);
		dock.lines = ["editor", "status", "footer"];
		tui.addChild(transcript);
		tui.addChild(dock);
		tui.setClearOnShrink(true);
		tui.start();
		try {
			tui.renderNow();
			await terminal.flush();
			const viewportTop = tui.viewportTop;
			for (const shrink of [
				() => {
					dock.lines = ["editor"];
				},
				() => {
					transcript.lines = transcript.lines.slice(0, -2);
				},
				() => {
					transcript.lines = transcript.lines.slice(0, viewportTop);
					dock.lines = [];
				},
			]) {
				shrink();
				tui.renderNow();
				await terminal.flush();
				assert.deepEqual(terminal.getScrollBuffer().filter(Boolean), [...transcript.lines, ...dock.lines]);
				assert.equal(tui.viewportTop, viewportTop);
			}
			dock.lines = ["editor returns"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["editor returns", "", "", "", "", ""]);
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[3J/);
		} finally {
			tui.stop();
		}
	});

	it("clears empty rows when content shrinks significantly", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		// Start with many lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Shrink to fewer lines
		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		// Should have triggered a full redraw to clear empty rows
		assert.ok(tui.fullRedraws > initialRedraws, "Content shrinkage should trigger full redraw");

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "First line preserved");
		assert.ok(viewport[1]?.includes("Line 1"), "Second line preserved");
		// Lines below should be empty (cleared)
		assert.strictEqual(viewport[2]?.trim(), "", "Line 2 should be cleared");
		assert.strictEqual(viewport[3]?.trim(), "", "Line 3 should be cleared");

		tui.stop();
	});

	it("handles shrink to single line", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to single line
		component.lines = ["Only line"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Only line"), "Single line rendered");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});

	it("handles shrink to empty", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// All lines should be empty
		assert.strictEqual(viewport[0]?.trim(), "", "Line 0 should be cleared");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});
});

describe("TUI differential rendering", () => {
	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render: 5 identical lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to 3 lines, all identical to before (no content changes in remaining lines)
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		// cursorRow should be 2 (last line of new content)
		// Verify by doing another render with a change on line 1
		component.lines = ["Line 0", "CHANGED", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// Line 1 should show "CHANGED", proving cursor tracking was correct
		assert.ok(viewport[1]?.includes("CHANGED"), `Expected "CHANGED" on line 1, got: ${viewport[1]}`);

		tui.stop();
	});

	it("renders correctly when only a middle line changes (spinner case)", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render
		component.lines = ["Header", "Working...", "Footer"];
		tui.start();
		await terminal.waitForRender();

		// Simulate spinner animation - only middle line changes
		const spinnerFrames = ["|", "/", "-", "\\"];
		for (const frame of spinnerFrames) {
			component.lines = ["Header", `Working ${frame}`, "Footer"];
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Header"), `Header preserved: ${viewport[0]}`);
			assert.ok(viewport[1]?.includes(`Working ${frame}`), `Spinner updated: ${viewport[1]}`);
			assert.ok(viewport[2]?.includes("Footer"), `Footer preserved: ${viewport[2]}`);
		}

		tui.stop();
	});

	it("resets styles after each rendered line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["\x1b[3mItalic", "Plain"];
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(getCellItalic(terminal, 1, 0), 0);
		tui.stop();
	});

	it("renders correctly when first line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only first line
		component.lines = ["CHANGED", "Line 1", "Line 2", "Line 3"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("CHANGED"), `First line changed: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("Line 3"), `Line 3 preserved: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when last line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only last line
		component.lines = ["Line 0", "Line 1", "Line 2", "CHANGED"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED"), `Last line changed: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when multiple non-adjacent lines change", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Change lines 1 and 3, keep 0, 2, 4 the same
		component.lines = ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("CHANGED 1"), `Line 1 changed: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED 3"), `Line 3 changed: ${viewport[3]}`);
		assert.ok(viewport[4]?.includes("Line 4"), `Line 4 preserved: ${viewport[4]}`);

		tui.stop();
	});

	it("handles transition from content to empty and back to content", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Start with content
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "Initial content rendered");

		// Clear to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		// Add content back - this should work correctly even after empty state
		component.lines = ["New Line 0", "New Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("New Line 0"), `New content rendered: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("New Line 1"), `New content line 1: ${viewport[1]}`);

		tui.stop();
	});

	it("full re-renders when deleted lines move the viewport upward", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should trigger a full redraw");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);

		tui.stop();
	});

	it("appends after a shrink without another full redraw once the viewport is reset", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 8 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should reset the viewport with a full redraw");
		const redrawsAfterShrink = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsAfterShrink, "Append should stay on the differential path");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);

		tui.stop();
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		const longChat = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const shortChat = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		const selectorLines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);

		chat.lines = longChat;
		editor.lines = editorLines;
		tui.start();
		await terminal.waitForRender();

		editor.lines = selectorLines;
		tui.requestRender();
		await terminal.waitForRender();

		editor.lines = editorLines;
		tui.requestRender();
		await terminal.waitForRender();

		const redrawsBeforeSwitch = tui.fullRedraws;
		chat.lines = shortChat;
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBeforeSwitch, "Branch switch should trigger a full redraw");

		const viewport = terminal.getViewport();
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Chat 12"), `Stale "Chat 12" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 13"), `Stale "Chat 13" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 14"), `Stale "Chat 14" at viewport row ${i}`);
		}

		assert.deepStrictEqual(viewport, [
			"Chat 5",
			"Chat 6",
			"Chat 7",
			"Chat 8",
			"Chat 9",
			"Chat 10",
			"Chat 11",
			"Editor 0",
			"Editor 1",
			"Editor 2",
		]);

		tui.stop();
	});
});

/** Counts the lines made ready for the terminal per frame. */
class CountingTuiMainScreen extends TuiMainScreen {
	preparedLines = 0;

	protected override prepareTextLine(line: string): string {
		this.preparedLines += 1;
		return super.prepareTextLine(line);
	}
}

// #6665: a frame must not process every transcript line again.
describe("TUI line reuse", () => {
	it("prepares only changed rows and the bottom screen", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new CountingTuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		tui.preparedLines = 0;
		component.lines = [...component.lines.slice(0, 29), "Status"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.preparedLines, 1);
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Status"]);

		// The fork leaves native history alone until the next replay.
		tui.preparedLines = 0;
		terminal.clearWrites();
		component.lines = ["Changed 0", ...component.lines.slice(1)];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.preparedLines, 0);
		assert.ok(!terminal.getWrites().includes("Changed 0"));
		tui.renderNow(true);
		assert.ok(terminal.getWrites().includes("Changed 0"));

		tui.stop();
	});

	it("clears a removed trailing empty line and appends after it", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["top", "a", ""];
		tui.start();
		await terminal.waitForRender();

		// The removed row stores "" (lines are kept without their reset), so it must still count as changed.
		terminal.clearWrites();
		component.lines = ["top", "a"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the removed row is cleared");
		component.lines = ["top", "a", "b"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["top", "a", "b", "", ""]);

		tui.stop();
	});

	it("resolves fake cursors above the screen again when the hardware cursor setting changes", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		const filler = new TestComponent();
		filler.lines = Array.from({ length: 10 }, (_, i) => `Line ${i}`);
		tui.addChild(input);
		tui.addChild(filler);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> abc"), "the input row is drawn again without its fake cursor");
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));

		tui.stop();
	});

	it("restores the rows an overlay covered once it closes", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const overlay = new TestComponent();
		overlay.lines = ["OVERLAY"];
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("OVERLAY"));

		handle.hide();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Line 29"]);

		tui.stop();
	});

	it("draws an image above the screen again after an overlay that registered a taller image hid it", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		// The image starts above the screen and reaches its first row. Its rows are not registered yet, so the
		// tallest registered image does not yet cover the distance from its line to the screen.
		const reach = getMaxKittyImageRows() + 3;
		const image = encodeKitty("AAAA", { columns: 2, rows: reach, imageId: 93, moveCursor: false });
		const filler = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		const imageRow = filler.length - 5 - (reach - 1);
		component.lines = [...filler.slice(0, imageRow), image, ...filler.slice(imageRow + 1)];
		tui.start();
		await terminal.waitForRender();

		// Rendering the overlay registers an image as tall as the reach, so the overlay hides the image.
		const overlay: Component = {
			render: () => {
				registerKittyImageMetadata({ imageId: 94, columns: 2, rows: reach, widthPx: 20, heightPx: 20 });
				return ["OVERLAY"];
			},
			invalidate: () => {},
		};
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();

		terminal.clearWrites();
		handle.hide();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(image), "the image line is drawn again once the overlay closes");

		tui.stop();
	});

	it("redraws former image rows after restoring render state, also when they became empty", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const first = new TuiMainScreen(terminal);
		const component = new TestComponent();
		first.addChild(component);
		component.lines = ["top", encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 95, moveCursor: false })];
		first.start();
		await terminal.waitForRender();
		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });

		const second = new TuiMainScreen(terminal);
		second.addChild(component);
		second.restoreRenderState(state);
		component.lines = ["top", ""];
		terminal.clearWrites();
		second.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the former image row is cleared");

		second.stop();
	});

	it("deletes images of reused rows above the screen during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 91, moveCursor: false });
		const lines = [image, ...Array.from({ length: 10 }, (_, i) => `Line ${i}`)];
		component.lines = lines;
		tui.start();
		await terminal.waitForRender();
		component.lines = [...lines.slice(0, 10), "Status"];
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		terminal.resize(50, 5);
		await settleResize(tui, terminal);
		assert.ok(terminal.getWrites().includes(deleteKittyImage(91)));

		tui.stop();
	});
});

describe("TUI fake cursor", () => {
	it("keeps the hardware cursor within the viewport when content shrinks", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal, true);
		const component = new TestComponent();
		component.lines = Array.from({ length: 11 }, (_, row) => `L${row}`);
		tui.addChild(component);
		tui.start();
		try {
			tui.renderNow();
			await terminal.flush();

			component.lines = component.lines.slice(0, 7);
			component.lines[4] += CURSOR_MARKER;
			terminal.clearWrites();
			tui.renderNow();
			await terminal.flush();
			assert.doesNotMatch(terminal.getWrites(), /\x1b\[3G/);

			component.lines = [...component.lines, "L7", "L8", "L9"];
			tui.renderNow();
			assert.deepEqual(await terminal.flushAndGetViewport(), ["L6", "L7", "L8", "L9", ""]);
		} finally {
			tui.stop();
		}
	});

	it("draws the focused fake cursor in reverse video and omits it when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(!terminal.getWrites().includes("\x1b_pi:"));

		tui.stop();
	});

	it("keeps the fake cursor of an unfocused input when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));
		tui.stop();
	});

	it("omits the focused fake cursor when truncation dropped its end marker", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const base = new TestComponent();
		base.lines = [sliceByColumn(`ab${CURSOR_MARKER}${renderFakeCursor("c")}def`, 0, 3, true)];
		tui.addChild(base);
		tui.start();
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(terminal.getWrites().endsWith("\x1b[3G"));
		tui.stop();
	});

	it("keeps the cursor when an overlay ends directly left of it", async () => {
		for (const showHardwareCursor of [false, true]) {
			const terminal = new LoggingVirtualTerminal(20, 5);
			const tui: TUI = new TuiMainScreen(terminal, showHardwareCursor);
			const base = new TestComponent();
			base.lines = [`abc${CURSOR_MARKER}${renderFakeCursor("d")}ef`];
			tui.addChild(base);
			const overlay = new TestComponent();
			overlay.lines = ["XXX"];
			tui.showOverlay(overlay, { row: 0, col: 0, width: 3 });
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes("XXX"));
			assert.strictEqual(writes.includes("\x1b[7md"), !showHardwareCursor);
			// The hardware cursor is positioned at column 4 in both modes
			assert.ok(writes.endsWith("\x1b[4G"));
			tui.stop();
		}
	});
});
