import { stripTerminalSequences, type Terminal, visibleWidth } from "@notagent-lite/tui";
import { expect } from "vitest";
import { createBuiltinTheme } from "../../src/config/theme/load.ts";
import type { Theme } from "../../src/config/theme/theme.ts";

export const WIDTHS = [1, 2, 10, 40, 80, 200] as const;

/** The dark built-in theme in truecolour. */
export function darkTheme(): Theme {
	return createBuiltinTheme("dark", "truecolor");
}

/** The rendered rows without escape sequences and without trailing padding, as frames in the specification. */
export function frame(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

/** Asserts that every row is exactly `width` columns wide. */
export function expectExactWidth(lines: readonly string[], width: number): void {
	for (const line of lines) expect(visibleWidth(line), JSON.stringify(line)).toBe(width);
}

/** Asserts that no row is wider than `width` columns. */
export function expectWithinWidth(lines: readonly string[], width: number): void {
	for (const line of lines) expect(visibleWidth(line), JSON.stringify(line)).toBeLessThanOrEqual(width);
}

/** A terminal that records what the renderer does with it, for constructing components that need a TUI. */
export class TestTerminal implements Terminal {
	columns = 80;
	rows = 30;
	readonly output: string[] = [];

	start(): void {
		this.output.push("start");
	}

	stop(): void {
		this.output.push("stop");
	}

	async drainInput(): Promise<void> {
		this.output.push("drain");
	}

	write(data: string): void {
		this.output.push(data);
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	moveBy(lines: number): void {
		this.output.push(`move ${lines}`);
	}

	hideCursor(): void {
		this.output.push("hide");
	}

	showCursor(): void {
		this.output.push("show");
	}

	clearLine(): void {
		this.output.push("clear line");
	}

	clearFromCursor(): void {
		this.output.push("clear from cursor");
	}

	clearScreen(): void {
		this.output.push("clear screen");
	}

	setTitle(title: string): void {
		this.output.push(`title ${title}`);
	}

	setProgress(active: boolean): void {
		this.output.push(`progress ${active}`);
	}

	setProgramStatus(): void {
		this.output.push("status");
	}
}
