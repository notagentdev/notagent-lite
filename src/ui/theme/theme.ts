import {
	backgroundAnsi,
	type Color,
	colorToOklch,
	colorToRgb,
	foregroundAnsi,
	parseColor,
	type RgbColor,
	rgbColor,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TerminalColors,
	type TextAttributes,
} from "@better-pi/tui";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SourceInfo } from "../../config/types.ts";
import type { ThemeAppearance, Theme as ThemeContract } from "../types.ts";
import { bold, inverse, italic, strikethrough, underline } from "./sgr.ts";
import { isBackgroundToken, TOKEN_NAMES, tokenRecord, type UiBg, type UiColor, type UiToken } from "./tokens.ts";

/** A resolved token value: `#rrggbb` (or another parseable colour), `""` for the terminal default, or a 0-255 index. */
export type ResolvedColorValue = string | number;

/** {@link ThemeContract.style} options, accepting the specification's additional tokens. */
export interface UiThemeStyle extends TextAttributes {
	fg?: UiColor | Color;
	bg?: UiBg | Color;
}

export interface ThemeOptions {
	name?: string;
	sourcePath?: string;
	sourceInfo?: SourceInfo;
	/** Declared appearance; detected from the colours when absent. */
	appearance?: ThemeAppearance;
	/** The terminal's reported default colours, used for tokens set to `""`. */
	terminalColors?: TerminalColors;
}

/** Assumed terminal default colours when the terminal did not report them. */
const GUESSED_DEFAULT_COLORS: Record<ThemeAppearance, { foreground: Color; background: Color }> = {
	dark: { foreground: parseColor("#e5e5e7"), background: parseColor("#000000") },
	light: { foreground: parseColor("#000000"), background: parseColor("#ffffff") },
};

/**
 * The colour theme. Escape sequences are computed once per token, so `fg()` and `bg()` on the render path are
 * a lookup and a concatenation. `fg(key, s)` closes with `ESC[39m` and never re-opens an outer colour.
 */
export class Theme implements ThemeContract {
	readonly name?: string;
	readonly sourcePath?: string;
	sourceInfo?: SourceInfo;
	readonly appearance: ThemeAppearance;
	readonly colors: Readonly<Record<UiToken, Color>>;
	private readonly mode: TerminalColorMode;
	private readonly ansi: ReadonlyMap<UiToken, string>;
	private readonly concrete: ReadonlyMap<UiToken, Color>;

	constructor(
		values: Readonly<Record<UiToken, ResolvedColorValue>>,
		mode: TerminalColorMode,
		options: ThemeOptions = {},
	) {
		this.name = options.name;
		this.sourcePath = options.sourcePath;
		this.sourceInfo = options.sourceInfo;
		this.mode = mode;
		const ansi = new Map<UiToken, string>();
		const concrete = new Map<UiToken, Color>();
		for (const token of TOKEN_NAMES) {
			const value = values[token];
			const background = isBackgroundToken(token);
			if (value === "") {
				ansi.set(token, background ? "\x1b[49m" : "\x1b[39m");
				continue;
			}
			const color = parseColor(value);
			concrete.set(token, color);
			ansi.set(token, background ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode));
		}
		this.ansi = ansi;
		this.concrete = concrete;
		this.appearance = options.appearance ?? detectAppearance(concrete) ?? "dark";
		this.colors = Object.freeze(resolveDefaultColors(concrete, this.appearance, options.terminalColors ?? {}));
	}

	style(text: string, options: UiThemeStyle): string {
		const { fg, bg } = options;
		const fgAnsi =
			fg === undefined ? undefined : typeof fg === "string" ? this.getFgAnsi(fg) : foregroundAnsi(fg, this.mode);
		const bgAnsi =
			bg === undefined ? undefined : typeof bg === "string" ? this.getBgAnsi(bg) : backgroundAnsi(bg, this.mode);
		return styleTextWithAnsi(text, fgAnsi, bgAnsi, options);
	}

	fg(color: UiColor, text: string): string {
		return `${this.getFgAnsi(color)}${text}\x1b[39m`;
	}

	bg(color: UiBg, text: string): string {
		return `${this.getBgAnsi(color)}${text}\x1b[49m`;
	}

	bold(text: string): string {
		return bold(text);
	}

	italic(text: string): string {
		return italic(text);
	}

	underline(text: string): string {
		return underline(text);
	}

	inverse(text: string): string {
		return inverse(text);
	}

	strikethrough(text: string): string {
		return strikethrough(text);
	}

	getFgAnsi(color: UiColor): string {
		return this.tokenAnsi(color);
	}

	getBgAnsi(color: UiBg): string {
		return this.tokenAnsi(color);
	}

	getColorMode(): TerminalColorMode {
		return this.mode;
	}

	/**
	 * The RGB value a token is emitted with, or undefined when it is not emitted as RGB (256-colour mode, a
	 * palette index, or the terminal default). Animations that blend colours need it.
	 */
	getRgb(token: UiToken): RgbColor | undefined {
		const color = this.concrete.get(token);
		if (this.mode !== "truecolor" || color === undefined || color.kind === "indexed") return undefined;
		const { r, g, b } = colorToRgb(color);
		return { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
	}

	getThinkingBorderColor(level: ThinkingLevel): (str: string) => string {
		const token = THINKING_LEVEL_TOKENS[level] ?? "thinkingOff";
		return (str) => this.fg(token, str);
	}

	getBashModeBorderColor(): (str: string) => string {
		return (str) => this.fg("bashMode", str);
	}

	private tokenAnsi(token: UiToken): string {
		const value = this.ansi.get(token);
		if (value === undefined) throw new Error(`Unknown theme color: ${token}`);
		return value;
	}
}

const THINKING_LEVEL_TOKENS: Partial<Record<ThinkingLevel, UiColor>> = {
	off: "thinkingOff",
	minimal: "thinkingMinimal",
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
	max: "thinkingMax",
};

function resolveDefaultColors(
	concrete: ReadonlyMap<UiToken, Color>,
	appearance: ThemeAppearance,
	terminal: TerminalColors,
): Record<UiToken, Color> {
	const guess = GUESSED_DEFAULT_COLORS[appearance];
	const foreground = terminal.foreground ? toColor(terminal.foreground) : guess.foreground;
	const background = terminal.background ? toColor(terminal.background) : guess.background;
	return tokenRecord((token) => concrete.get(token) ?? (isBackgroundToken(token) ? background : foreground));
}

function toColor(rgb: RgbColor): Color {
	return rgbColor(rgb.r, rgb.g, rgb.b);
}

/** The background a theme is designed for, from the lightness of its own foreground and background colours. */
function detectAppearance(concrete: ReadonlyMap<UiToken, Color>): ThemeAppearance | undefined {
	const foregrounds: Color[] = [];
	const backgrounds: Color[] = [];
	for (const [token, color] of concrete) {
		// Palette colours 0-15 follow the user's terminal palette, so they say nothing about the theme.
		if (color.kind === "indexed" && color.index < 16) continue;
		(isBackgroundToken(token) ? backgrounds : foregrounds).push(color);
	}
	const fg = averageLightness(foregrounds);
	const bg = averageLightness(backgrounds);
	if (fg !== undefined && bg !== undefined) return bg < fg ? "dark" : "light";
	if (bg !== undefined) return bg < 0.5 ? "dark" : "light";
	if (fg !== undefined) return fg > 0.5 ? "dark" : "light";
	return undefined;
}

function averageLightness(colors: readonly Color[]): number | undefined {
	if (colors.length === 0) return undefined;
	return colors.reduce((sum, color) => sum + colorToOklch(color).l, 0) / colors.length;
}
