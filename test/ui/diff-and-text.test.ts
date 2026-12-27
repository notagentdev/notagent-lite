import { TuiMainScreen } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { createBuiltinTheme } from "../../src/config/theme/load.ts";
import { diffInfoLine, renderDiffRows, washedAddedRow } from "../../src/ui/diff/diff.ts";
import { BorderedLoader } from "../../src/ui/shared/bordered-loader.ts";
import {
	formatBytes,
	formatDuration,
	formatLiveDuration,
	formatPreciseDuration,
	formatThousands,
	formatTokenCount,
} from "../../src/ui/text/format.ts";
import { shortenHome } from "../../src/ui/text/paths.ts";
import { sanitizeLine, sanitizeText } from "../../src/ui/text/sanitize.ts";
import { darkTheme, frame, TestTerminal } from "./helpers.ts";

const theme = darkTheme();

describe("diff rows", () => {
	it("draws context, removed and added rows with their colours and washes", () => {
		const [context, removed, added] = renderDiffRows(theme, " 10 a\n-11 b\n+11 c", undefined);
		expect(context).toBe(`\x1b[0m${theme.fg("toolDiffContext", " 10")} a\x1b[0m`);
		expect(removed?.startsWith(`\x1b[48;2;74;34;29m${theme.fg("toolDiffRemoved", "-11")} `)).toBe(true);
		expect(added?.endsWith("\x1b[48;2;34;58;43m\x1b[39m")).toBe(true);
	});

	it("emphasises only the changed words of a one-to-one modification", () => {
		const [removed, added] = renderDiffRows(theme, "-1     let x = 1;\n+1     let x = 2;", undefined);
		expect(removed).toContain("\x1b[48;2;89;35;31m1\x1b[48;2;74;34;29m");
		expect(added).toContain("\x1b[48;2;31;73;52m2\x1b[48;2;34;58;43m");
		expect(added).not.toContain("\x1b[48;2;31;73;52m    ");
	});

	it.each([
		["a  =  foo;", "a = bar;", "foo", "bar"],
		["return   foo", "return bar", "foo", "bar"],
		["if (a)  {  x( 1 ) }", "if (a) { x(2) }", "1", "2"],
		["\u{1F600}   call(old)", "\u{1F600} call(fresh)", "old", "fresh"],
	])("marks the changed word although the spaces in %j differ", (before, after, removedWord, addedWord) => {
		const plain = createBuiltinTheme("dark", "256color");
		const marked = renderDiffRows(plain, `-1 ${before}\n+1 ${after}`, undefined).map((row) =>
			[...row.matchAll(/\x1b\[7m(.*?)\x1b\[27m/g)].map(([, words]) => words?.trim()),
		);
		expect(marked).toEqual([[removedWord], [addedWord]]);
	});

	it("draws a change of very long lines without a pause", () => {
		const line = (offset: number) =>
			Array.from({ length: 5000 }, (...[, index]) => `w${(index * offset) % 977}`).join(" ");
		const started = performance.now();
		const rows = renderDiffRows(theme, `-1 ${line(3)}\n+1 ${line(7)}`, undefined);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(rows).toHaveLength(2);
		// A small change in a long line still gets its marks.
		const [removed] = renderDiffRows(theme, `-1 ${line(3)} old\n+1 ${line(3)} new`, undefined);
		expect(removed).toContain("\x1b[48;2;89;35;31mold\x1b[48;2;74;34;29m");
	});

	it("uses inverse video for the emphasis without truecolour", () => {
		const plain = createBuiltinTheme("dark", "256color");
		const [, added] = renderDiffRows(plain, "-1 a b\n+1 a c", undefined);
		expect(added).toContain("\x1b[7mc\x1b[27m");
	});

	it("does not emphasise words when several lines changed", () => {
		const rows = renderDiffRows(theme, "-1 a\n-2 b\n+1 c", undefined);
		expect(rows.join("")).not.toContain("\x1b[48;2;31;73;52m");
		expect(rows).toHaveLength(3);
	});

	it("keeps elisions and unparseable lines in the context colour", () => {
		const [elision, other] = renderDiffRows(theme, "    ...\nnot a diff line", undefined);
		expect(frame([elision ?? ""])).toEqual(["    ..."]);
		expect(other).toBe(`\x1b[0m${theme.fg("toolDiffContext", "not a diff line")}\x1b[0m`);
	});

	it("highlights content by language while keeping the wash", () => {
		const [added] = renderDiffRows(theme, "+1 const a = 1;", "typescript");
		expect(added).toContain(theme.fg("syntaxKeyword", "const"));
		expect(added?.startsWith("\x1b[48;2;34;58;43m")).toBe(true);
	});

	it("builds washed added rows and info lines", () => {
		expect(washedAddedRow(theme, "1", "x")).toBe(
			`\x1b[48;2;34;58;43m${theme.fg("toolDiffAdded", "+1")} x\x1b[48;2;34;58;43m\x1b[39m`,
		);
		expect(diffInfoLine(theme, 1, 0)).toBe(theme.fg("muted", "Added 1 line"));
		expect(diffInfoLine(theme, 0, 3)).toBe(theme.fg("muted", "Removed 3 lines"));
		expect(diffInfoLine(theme, 2, 1)).toBe(theme.fg("muted", "Added 2 lines, removed 1 line"));
		expect(diffInfoLine(theme, 0, 0)).toBeUndefined();
	});
});

describe("text helpers", () => {
	it("formats durations the same way everywhere", () => {
		expect([0, 59_000, 60_000, 95_000, 3_600_000, 3_900_000].map(formatDuration)).toEqual([
			"0s",
			"59s",
			"1m 0s",
			"1m 35s",
			"1h 0m",
			"1h 5m",
		]);
		expect(formatLiveDuration(999)).toBeUndefined();
		expect(formatLiveDuration(1000)).toBe("1s");
		expect(formatPreciseDuration(523)).toBe("523ms");
		expect(formatPreciseDuration(4200)).toBe("4s");
	});

	it("formats token counts, thousands and byte sizes", () => {
		expect([999, 1400, 12_000, 12_500, 1_400_000, 12_000_000].map(formatTokenCount)).toEqual([
			"999",
			"1.4k",
			"12k",
			"13k",
			"1.4M",
			"12M",
		]);
		expect(formatThousands(12345)).toBe("12,345");
		expect(formatBytes(51200)).toBe("50.0KB");
		expect(formatBytes(512)).toBe("512B");
	});

	it("removes escape sequences and control characters but keeps tabs and line breaks", () => {
		expect(sanitizeText("a\x1b[31mb\x1b]8;;x\x07c\r\nd\re\tf\x00")).toBe("abc\nd\ne\tf");
		expect(sanitizeLine("a\nb\tc")).toBe("a b c");
	});

	it("shortens the home directory with either separator", () => {
		expect(shortenHome("/home/dev/x", "/home/dev")).toBe("~/x");
		expect(shortenHome("C:\\Users\\dev\\x", "C:\\Users\\dev\\")).toBe("~\\x");
		expect(shortenHome("/home/devx", "/home/dev")).toBe("/home/devx");
		expect(shortenHome("/home/dev", "/home/dev")).toBe("~");
	});
});

describe("bordered loader", () => {
	it("frames the loader between border rules with a cancel hint", () => {
		const loader = new BorderedLoader(new TuiMainScreen(new TestTerminal()), theme, "Fetching...");
		const rows = frame(loader.render(30));
		loader.dispose();
		expect(rows[0]).toBe("─".repeat(30));
		expect(rows.at(-1)).toBe("─".repeat(30));
		expect(rows.some((row) => row.includes("Fetching..."))).toBe(true);
		expect(rows.some((row) => row.includes("cancel"))).toBe(true);
		expect(loader.signal.aborted).toBe(false);
	});

	it("has a signal that never aborts when not cancellable", () => {
		const loader = new BorderedLoader(new TuiMainScreen(new TestTerminal()), theme, "Working...", {
			cancellable: false,
		});
		loader.handleInput("\x1b");
		loader.dispose();
		expect(loader.signal.aborted).toBe(false);
		expect(frame(loader.render(30)).some((row) => row.includes("cancel"))).toBe(false);
	});
});
