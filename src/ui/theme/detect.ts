import type { TerminalColors } from "@notagent-lite/tui";
import type { TerminalTheme } from "../types.ts";

/**
 * Dark or light from a `COLORFGBG` value (`fg;bg` or `fg;xpm;bg`), or undefined without a usable background
 * index. The index refers to the terminal's own palette, so it is classified by index as Vim does: 0-6 and 8
 * are dark, 7 and 9-15 are light.
 */
export function detectColorFgBgTheme(colorFgBg: string | undefined): TerminalTheme | undefined {
	const background = colorFgBg?.split(";").at(-1)?.trim();
	if (!background || !/^\d{1,2}$/.test(background)) return undefined;
	const index = Number(background);
	if (index > 15) return undefined;
	return index <= 6 || index === 8 ? "dark" : "light";
}

/**
 * Whether the terminal is dark or light: its reported background decides (Rec. 601 luma), then its light/dark
 * report, then `COLORFGBG`, then dark.
 */
export function detectTerminalTheme(
	colors: TerminalColors,
	reportedScheme: TerminalTheme | undefined,
	colorFgBg: string | undefined,
): TerminalTheme {
	const { background } = colors;
	if (background) return 0.299 * background.r + 0.587 * background.g + 0.114 * background.b > 127.5 ? "light" : "dark";
	return reportedScheme ?? detectColorFgBgTheme(colorFgBg) ?? "dark";
}

/**
 * The theme name a `theme` setting selects: a `light/dark` pair resolves by the terminal's appearance, a single
 * name is taken as is, and no setting selects the built-in theme matching the terminal.
 */
export function resolveThemeSetting(setting: string | undefined, terminal: TerminalTheme): string {
	if (setting === undefined || setting.trim() === "") return terminal;
	const parts = setting.split("/");
	if (parts.length !== 2) return setting.trim();
	const [light, dark] = parts.map((part) => part.trim());
	if (!light || !dark) throw new Error(`Invalid theme setting "${setting}": expected "<light theme>/<dark theme>"`);
	return terminal === "light" ? light : dark;
}
