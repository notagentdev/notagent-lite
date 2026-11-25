import type { SourceInfo } from "../config/types.ts";
import { createBuiltinTheme, type Theme as ThemeInstance } from "../ui/index.ts";
import type { Theme } from "../ui/types.ts";

/** The interactive host publishes its theme here. */
let activeTheme: ThemeInstance | undefined;

export function setActiveTheme(theme: ThemeInstance): void {
	activeTheme = theme;
}

export function getActiveTheme(): ThemeInstance {
	activeTheme ??= createBuiltinTheme("dark", "truecolor");
	return activeTheme;
}

class LiveTheme implements Theme {
	get name() {
		return getActiveTheme().name;
	}

	get sourcePath() {
		return getActiveTheme().sourcePath;
	}

	get sourceInfo() {
		return getActiveTheme().sourceInfo;
	}

	set sourceInfo(info: SourceInfo | undefined) {
		getActiveTheme().sourceInfo = info;
	}

	get appearance() {
		return getActiveTheme().appearance;
	}

	get colors() {
		return getActiveTheme().colors;
	}

	// Extensions can keep these callbacks across theme changes.
	readonly style: ThemeInstance["style"] = (text, options) => getActiveTheme().style(text, options);
	readonly fg: ThemeInstance["fg"] = (color, text) => getActiveTheme().fg(color, text);
	readonly bg: ThemeInstance["bg"] = (color, text) => getActiveTheme().bg(color, text);
	readonly bold: Theme["bold"] = (text) => getActiveTheme().bold(text);
	readonly italic: Theme["italic"] = (text) => getActiveTheme().italic(text);
	readonly underline: Theme["underline"] = (text) => getActiveTheme().underline(text);
	readonly inverse: Theme["inverse"] = (text) => getActiveTheme().inverse(text);
	readonly strikethrough: Theme["strikethrough"] = (text) => getActiveTheme().strikethrough(text);
	readonly getFgAnsi: ThemeInstance["getFgAnsi"] = (color) => getActiveTheme().getFgAnsi(color);
	readonly getBgAnsi: ThemeInstance["getBgAnsi"] = (color) => getActiveTheme().getBgAnsi(color);
	readonly getColorMode: Theme["getColorMode"] = () => getActiveTheme().getColorMode();
	readonly getRgb: ThemeInstance["getRgb"] = (token) => getActiveTheme().getRgb(token);
	readonly getThinkingBorderColor: Theme["getThinkingBorderColor"] = (level) =>
		getActiveTheme().getThinkingBorderColor(level);
	readonly getBashModeBorderColor: Theme["getBashModeBorderColor"] = () => getActiveTheme().getBashModeBorderColor();
}

export const liveTheme = new LiveTheme();
