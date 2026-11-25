import { type Component, sliceByColumn, truncateToWidth, visibleWidth } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { blankRow, fitLine } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";

export interface StartupInfo {
	readonly appName: string;
	readonly version: string;
	/** The working directory, shown as given. */
	readonly cwd: string;
	/** The git branch, or undefined outside a repository. */
	readonly gitBranch: string | undefined;
	/** `provider/id`, or undefined when no model is selected. */
	readonly model: string | undefined;
}

const MAX_WIDTH = 80;

/**
 * The startup card between two blank rows: title, help, an empty row, `Directory:`, `Git:` and `Model:` inside a
 * rounded frame as wide as its content plus six columns (at most 80). Below eight columns only the title is drawn.
 */
export class StartupHeader implements Component {
	private theme: Theme;
	private info: StartupInfo;

	constructor(theme: Theme, info: StartupInfo) {
		this.theme = theme;
		this.info = info;
	}

	setInfo(info: StartupInfo): void {
		this.info = info;
	}

	setTheme(theme: Theme): void {
		this.theme = theme;
	}

	render(width: number): string[] {
		return [blankRow(width), ...this.card(width), blankRow(width)];
	}

	invalidate(): void {
		// Nothing is cached: the card is drawn from the info on every render.
	}

	private card(width: number): string[] {
		const { theme, info } = this;
		const field = (label: string, value: string, color: "text" | "accent") =>
			`${theme.bold(theme.fg("muted", label))} ${theme.fg(color, sanitizeLine(value))}`;
		const title = `${theme.fg("text", "Welcome to ")}${theme.bold(theme.fg("accent", sanitizeLine(info.appName)))}${theme.fg("dim", ` v${sanitizeLine(info.version)}`)}`;
		if (width < 8) return [fitLine(sliceByColumn(title, 0, width, true), width)];
		const contents = [
			title,
			`${theme.fg("text", "Send ")}${theme.bold(theme.fg("accent", "/help"))}${theme.fg("muted", " for help information.")}`,
			"",
			field("Directory:", info.cwd, "text"),
			field("Git:", info.gitBranch ?? "not a repository", "accent"),
			field("Model:", info.model ?? "not set, use /model to select", "accent"),
		];
		const contentWidth = Math.max(...contents.map((content) => visibleWidth(content)));
		const cardWidth = Math.min(width, MAX_WIDTH, contentWidth + 6) - 2;
		const innerWidth = cardWidth - 4;
		const edge = (left: string, right: string) =>
			` ${theme.fg("text", left)}${theme.fg("text", "─".repeat(cardWidth - 2))}${theme.fg("text", right)} `;
		const body = (content: string) => {
			const text = truncateToWidth(content, innerWidth, "…");
			const padded = text + blankRow(innerWidth - visibleWidth(text));
			return ` ${theme.fg("text", "│")} ${padded} ${theme.fg("text", "│")} `;
		};
		return [edge("╭", "╮"), ...contents.map(body), edge("╰", "╯")].map((row) => fitLine(row, width));
	}
}
