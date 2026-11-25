import { describe, expect, it } from "vitest";
import { createBuiltinTheme } from "../../src/config/theme/load.ts";
import { renderIndicator } from "../../src/ui/status/indicator.ts";
import { AnimationScheduler, BLINK_PERIOD_MS, type TimerHost } from "../../src/ui/status/scheduler.ts";
import { fadeAt, fadeTowardBackground, shimmer } from "../../src/ui/status/shimmer.ts";
import { StatusRegion } from "../../src/ui/status/status-region.ts";
import { darkTheme, expectExactWidth, frame, WIDTHS } from "./helpers.ts";

const theme = darkTheme();
const options = { interruptKey: "escape" };

describe("shimmer", () => {
	it("follows the raised-cosine band formula", () => {
		expect(fadeAt(0, 10)).toBeCloseTo(0.9);
		expect(fadeAt(0, 15)).toBeCloseTo(0);
		expect(fadeAt(0, 16)).toBe(0);
		expect(fadeAt(0, 12.5)).toBeCloseTo(0.5 * (1 + Math.cos(Math.PI / 2)) * 0.9);
	});

	it("puts the band at ((elapsed mod 2 s) / 2 s) * (chars + 20)", () => {
		const base = { r: 200, g: 200, b: 200 };
		const fade = { r: 100, g: 100, b: 100 };
		// "ab": period 22; at 1000 ms the position is 11, so "b" (index 1, offset 11) is at the band centre.
		const text = shimmer("ab", base, fade, 1000);
		const centre = Math.round(200 * 0.1 + 100 * 0.9);
		expect(text).toContain(`\x1b[38;2;${centre};${centre};${centre}mb`);
		expect(text.endsWith("\x1b[39m")).toBe(true);
		expect(shimmer("ab", base, fade, 3000)).toBe(text);
	});

	it("emits one colour sequence per run of equal colour", () => {
		const text = shimmer("x".repeat(40), { r: 1, g: 2, b: 3 }, { r: 9, g: 9, b: 9 }, 0);
		expect(text).toBe(`\x1b[38;2;1;2;3m${"x".repeat(40)}\x1b[39m`);
	});

	it("fades toward black for light text and toward white for dark text", () => {
		expect(fadeTowardBackground({ r: 212, g: 212, b: 212 })).toEqual({ r: 0, g: 0, b: 0 });
		expect(fadeTowardBackground({ r: 31, g: 35, b: 40 })).toEqual({ r: 255, g: 255, b: 255 });
	});
});

describe("status indicator frames", () => {
	it("shows a blank row and `* Working...`", () => {
		const rows = renderIndicator(theme, { kind: "working", startedAt: 0 }, 500, 40, options);
		expect(frame(rows)).toEqual(["", "* Working..."]);
		expectExactWidth(rows, 40);
	});

	it("adds the running time once a second has passed", () => {
		const rows = renderIndicator(theme, { kind: "working", startedAt: 0 }, 12_400, 40, options);
		expect(frame(rows)).toEqual(["", "* Working... (12s)"]);
		expect(rows[1]).toContain(`${theme.fg("dim", "(")}${theme.fg("muted", "12s")}${theme.fg("dim", ")")}`);
	});

	it("settles into a dim `* Worked for` row", () => {
		expect(renderIndicator(theme, { kind: "settled", durationMs: 14_200 }, 0, 40, options)[1]).toBe(
			`${theme.fg("dim", "* ")}${theme.fg("dim", "Worked for 14s")}${" ".repeat(24)}`,
		);
		expect(frame(renderIndicator(theme, { kind: "settled", durationMs: 850 }, 0, 40, options))).toEqual([
			"",
			"* Worked for 850ms",
		]);
	});

	it("counts a retry down in the warning colour from column 1, without a clock", () => {
		const rows = renderIndicator(theme, { kind: "retry", attempt: 2, maxAttempts: 5, retryAt: 3000 }, 400, 60, options);
		expect(frame(rows)).toEqual(["", " Retrying (2/5) in 3s... (escape to cancel)"]);
		const staticRows = renderIndicator(
			createBuiltinTheme("dark", "256color"),
			{ kind: "retry", attempt: 2, maxAttempts: 5, retryAt: 3000 },
			400,
			60,
			options,
		);
		expect(staticRows[1]).toContain(createBuiltinTheme("dark", "256color").getFgAnsi("warning"));
	});

	it("names the compaction reason", () => {
		const at = (reason: "manual" | "threshold" | "overflow") =>
			frame(renderIndicator(theme, { kind: "compaction", startedAt: 0, reason }, 0, 80, options))[1];
		expect(at("manual")).toBe("* Compacting context... (escape to cancel)");
		expect(at("threshold")).toBe("* Auto-compacting... (escape to cancel)");
		expect(at("overflow")).toBe("* Context overflow detected, Auto-compacting... (escape to cancel)");
	});

	it("shows a branch summary from column 1", () => {
		const rows = renderIndicator(theme, { kind: "branchSummary", startedAt: 0 }, 0, 60, options);
		expect(frame(rows)).toEqual(["", " Summarizing branch... (escape to cancel)"]);
	});

	it("wraps under the message column and keeps two blank rows below four columns", () => {
		expect(
			frame(renderIndicator(theme, { kind: "working", startedAt: 0, message: "alpha beta gamma" }, 0, 10, options)),
		).toEqual(["", "* alpha", "  beta", "  gamma"]);
		expect(frame(renderIndicator(theme, { kind: "working", startedAt: 0 }, 0, 3, options))).toEqual(["", ""]);
	});

	it("draws the message statically in its base colour without truecolour", () => {
		const plain = createBuiltinTheme("dark", "256color");
		const [, row] = renderIndicator(plain, { kind: "working", startedAt: 0 }, 0, 20, options);
		expect(row).toContain(plain.fg("text", "Working..."));
	});

	it("fits every width", () => {
		for (const width of WIDTHS) {
			for (const state of [
				{ kind: "working", startedAt: 0 },
				{ kind: "settled", durationMs: 5000 },
				{ kind: "retry", attempt: 1, maxAttempts: 3, retryAt: 9000 },
			] as const) {
				expectExactWidth(renderIndicator(theme, state, 4000, width, options), width);
			}
		}
	});
});

class FakeTimers implements TimerHost<number> {
	time = 0;
	private nextHandle = 0;
	private pending: { at: number; callback: () => void; handle: number }[] = [];

	now(): number {
		return this.time;
	}

	setTimeout(callback: () => void, ms: number): number {
		const handle = ++this.nextHandle;
		this.pending.push({ at: this.time + ms, callback, handle });
		return handle;
	}

	clearTimeout(handle: number): void {
		this.pending = this.pending.filter((entry) => entry.handle !== handle);
	}

	get count(): number {
		return this.pending.length;
	}

	nextDelay(): number | undefined {
		const next = this.pending[0];
		return next === undefined ? undefined : next.at - this.time;
	}

	advance(ms: number): void {
		const end = this.time + ms;
		for (;;) {
			this.pending.sort((a, b) => a.at - b.at);
			const next = this.pending[0];
			if (next === undefined || next.at > end) break;
			this.pending.shift();
			this.time = next.at;
			next.callback();
		}
		this.time = end;
	}
}

describe("animation scheduler", () => {
	it("runs no timer while nothing animates or while stopped", () => {
		const timers = new FakeTimers();
		const scheduler = new AnimationScheduler(timers, () => undefined);
		scheduler.start();
		expect(timers.count).toBe(0);
		scheduler.setDemand({ shimmer: true, blink: false, timers: false });
		expect(timers.count).toBe(1);
		scheduler.stop();
		expect(timers.count).toBe(0);
		scheduler.setDemand({ shimmer: true, blink: true, timers: true });
		expect(timers.count).toBe(0);
	});

	it("wakes every 32 ms for a shimmer, every 250 ms for clocks and at blink edges", () => {
		const timers = new FakeTimers();
		let frames = 0;
		const scheduler = new AnimationScheduler(timers, () => frames++);
		scheduler.start();
		scheduler.setDemand({ shimmer: true, blink: false, timers: true });
		expect(timers.nextDelay()).toBe(32);
		timers.advance(320);
		expect(frames).toBe(10);
		scheduler.setDemand({ shimmer: false, blink: false, timers: true });
		expect(timers.nextDelay()).toBe(250);
		scheduler.setDemand({ shimmer: false, blink: true, timers: false });
		expect(timers.nextDelay()).toBe(600 - (320 % 600));
	});

	it("shares one blink phase: visible for 600 ms of every 1200 ms", () => {
		const timers = new FakeTimers();
		const scheduler = new AnimationScheduler(timers, () => undefined);
		scheduler.start();
		scheduler.setDemand({ shimmer: false, blink: true, timers: false });
		expect(scheduler.current().blinkOn).toBe(true);
		timers.advance(600);
		expect(scheduler.current().blinkOn).toBe(false);
		timers.advance(600);
		expect(scheduler.current().blinkOn).toBe(true);
		expect(scheduler.current().now).toBe(BLINK_PERIOD_MS);
	});

	it("keeps dots visible and stops blink wake-ups while blinking is not allowed", () => {
		const timers = new FakeTimers();
		const scheduler = new AnimationScheduler(timers, () => undefined);
		scheduler.start();
		scheduler.setDemand({ shimmer: false, blink: true, timers: false });
		timers.advance(700);
		scheduler.setBlinkAllowed(false);
		expect(scheduler.current().blinkOn).toBe(true);
		expect(timers.count).toBe(0);
	});
});

describe("status region", () => {
	it("is two blank rows while idle and asks for no animation", () => {
		const clock = { current: () => ({ now: 0, blinkOn: true }) };
		const region = new StatusRegion(theme, clock, options);
		expect(region.render(30)).toEqual([" ".repeat(30), " ".repeat(30)]);
		expect(region.animationDemand()).toEqual({ shimmer: false, blink: false, timers: false });
	});

	it("draws the indicator at the clock's frame time and asks for shimmer and clock frames", () => {
		let now = 0;
		const region = new StatusRegion(theme, { current: () => ({ now, blinkOn: true }) }, options);
		region.setState({ kind: "working", startedAt: 0 });
		now = 2500;
		expect(frame(region.render(40))).toEqual(["", "* Working... (2s)"]);
		expect(region.animationDemand()).toEqual({ shimmer: true, blink: false, timers: true });
		region.setState({ kind: "settled", durationMs: 2500 });
		expect(region.animationDemand()).toEqual({ shimmer: false, blink: false, timers: false });
	});
});

it("Schedules arbitrary spinner deadlines without polling at the shimmer interval", () => {
	const timers = new FakeTimers();
	const times: number[] = [];
	const scheduler = new AnimationScheduler(timers, () => times.push(timers.time));
	scheduler.start();
	scheduler.setDemand({ shimmer: false, blink: false, timers: false, deadline: 180 });
	timers.advance(179);
	expect(times).toEqual([]);
	timers.advance(1);
	expect(times).toEqual([180]);
	scheduler.setDemand({ shimmer: false, blink: false, timers: false, deadline: 185 });
	timers.advance(20);
	expect(times).toEqual([180, 185]);
	expect(timers.count).toBe(0);
});
