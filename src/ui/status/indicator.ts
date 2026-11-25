import type { RgbColor } from "@better-pi/tui";
import { formatLiveDuration, formatPreciseDuration } from "../text/format.ts";
import { blankRow, fitLine, textRows, wrapText } from "../text/layout.ts";
import type { Theme } from "../theme/theme.ts";
import type { UiColor } from "../theme/tokens.ts";
import { fadeTowardBackground, shimmerSlice } from "./shimmer.ts";

/** Why a compaction runs; it decides the message. */
export type CompactionReason = "manual" | "threshold" | "overflow";

/** An activity the status indicator reports. Times are in the host clock's milliseconds. */
export type IndicatorState =
	| { readonly kind: "working"; readonly startedAt: number; readonly message?: string }
	| { readonly kind: "compaction"; readonly startedAt: number; readonly reason: CompactionReason }
	| { readonly kind: "branchSummary"; readonly startedAt: number }
	| { readonly kind: "retry"; readonly attempt: number; readonly maxAttempts: number; readonly retryAt: number }
	| { readonly kind: "settled"; readonly durationMs: number };

export interface IndicatorOptions {
	/** Display text of the interrupt key, `escape` by default. */
	readonly interruptKey: string;
	/** The terminal's reported background, which the shimmer fades toward. */
	readonly terminalBackground?: RgbColor;
}

const PREFIX = "* ";

/** The two (or, when the message wraps, more) rows of an indicator: a blank row, then the message. */
export function renderIndicator(
	theme: Theme,
	state: IndicatorState,
	now: number,
	width: number,
	options: IndicatorOptions,
): string[] {
	const message = indicatorMessage(state, now, options.interruptKey);
	const suffix = clockSuffix(theme, state, now);
	const phase = state.kind === "retry" || state.kind === "settled" ? now : now - state.startedAt;
	if (state.kind === "retry" || state.kind === "branchSummary") {
		const text = animate(theme, baseColor(state), message, phase, options, 0) + suffix;
		return [blankRow(width), ...textRows(text, 1, width)];
	}
	if (width < 4) return [blankRow(width), blankRow(width)];
	if (state.kind === "settled") {
		return gutterRows(theme.fg("dim", PREFIX), theme.fg("dim", message), width);
	}
	const combined = PREFIX + message;
	const prefix = animate(theme, "text", combined, phase, options, 0, PREFIX.length);
	const body = animate(theme, "text", combined, phase, options, PREFIX.length) + suffix;
	return gutterRows(prefix, body, width);
}

/** Whether the indicator animates its message (it does only with an RGB base colour). */
export function isIndicatorAnimated(theme: Theme, state: IndicatorState): boolean {
	return state.kind !== "settled" && theme.getRgb(baseColor(state)) !== undefined;
}

/** Whether the indicator shows a time that changes every second. */
export function hasIndicatorClock(state: IndicatorState): boolean {
	return state.kind !== "settled";
}

function indicatorMessage(state: IndicatorState, now: number, interruptKey: string): string {
	const cancel = `(${interruptKey} to cancel)`;
	switch (state.kind) {
		case "working":
			return state.message ?? "Working...";
		case "compaction":
			if (state.reason === "manual") return `Compacting context... ${cancel}`;
			return `${state.reason === "overflow" ? "Context overflow detected, " : ""}Auto-compacting... ${cancel}`;
		case "branchSummary":
			return `Summarizing branch... ${cancel}`;
		case "retry": {
			const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
			return `Retrying (${state.attempt}/${state.maxAttempts}) in ${seconds}s... ${cancel}`;
		}
		case "settled":
			return `Worked for ${formatPreciseDuration(state.durationMs)}`;
	}
}

function baseColor(state: IndicatorState): UiColor {
	return state.kind === "retry" ? "warning" : "text";
}

/** ` (12s)` once a second has passed; never for a retry, whose countdown is its clock. */
function clockSuffix(theme: Theme, state: IndicatorState, now: number): string {
	if (state.kind === "retry" || state.kind === "settled") return "";
	const elapsed = formatLiveDuration(now - state.startedAt);
	if (elapsed === undefined) return "";
	return ` ${theme.fg("dim", "(")}${theme.fg("muted", elapsed)}${theme.fg("dim", ")")}`;
}

/** Characters `[start, end)` of `text`, shimmered (at `phase` ms into the sweep) when the base colour has RGB, otherwise in the base colour. */
function animate(
	theme: Theme,
	color: UiColor,
	text: string,
	phase: number,
	options: IndicatorOptions,
	start: number,
	end = Number.POSITIVE_INFINITY,
): string {
	const base = theme.getRgb(color);
	if (base === undefined) return theme.fg(color, [...text].slice(start, end).join(""));
	const fade = options.terminalBackground ?? fadeTowardBackground(base);
	return shimmerSlice(text, base, fade, phase, start, end);
}

/**
 * The message wrapped at `W - 3` with the prefix in columns 0-1 of its first row and two spaces before every
 * other row: the loader's `Text(paddingX 1)` at `W - 1`, whose first leading space the prefix replaces.
 */
function gutterRows(prefix: string, body: string, width: number): string[] {
	const rows = wrapText(body, width - 3);
	return [blankRow(width), ...rows.map((row, index) => fitLine(`${index === 0 ? prefix : "  "}${row} `, width))];
}
