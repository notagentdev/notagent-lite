import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperlink } from "@notagent-lite/tui";
import type { Theme } from "../../../config/index.ts";
import { fitLine, wrapText } from "../../text/layout.ts";
import { shortenHome } from "../../text/paths.ts";
import { oneLine } from "../../text/sanitize.ts";
import type { ChatEnvironment } from "../context.ts";
import type { ToolResultData } from "../items.ts";

/** The text blocks of a result, joined by line breaks. */
export function resultText(result: ToolResultData | undefined): string {
	if (result === undefined) return "";
	return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Output without the empty lines around it. The first line keeps its indent, which can align it with the next ones. */
export function trimOutput(text: string): string {
	return text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/** Whether a result has visible text, which makes an expanded block end with the collapse hint. */
export function hasTextOutput(result: ToolResultData | undefined): boolean {
	return resultText(result).trim() !== "";
}

/** A string argument: its value, `undefined` when absent, or `null` when present with another type. */
export function stringArg(args: Readonly<Record<string, unknown>>, ...names: string[]): string | undefined | null {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "string") return value;
		if (value !== undefined) return null;
	}
	return undefined;
}

/**
 * A path argument for a call line: `~`-shortened, in `toolOutput`, as an OSC 8 `file://` link when the terminal
 * supports links. A missing or non-string path is `[invalid arg]`, an empty one `...`.
 */
export function pathCallText(theme: Theme, env: ChatEnvironment, value: string | undefined | null): string {
	if (value === undefined || value === null) return theme.fg("error", "[invalid arg]");
	const path = oneLine(value);
	if (path === "") return theme.fg("toolOutput", "...");
	const styled = theme.fg("toolOutput", shortenHome(path, env.homeDir));
	if (!env.hyperlinks) return styled;
	return hyperlink(styled, pathToFileURL(isAbsolute(path) ? path : resolve(env.cwd, path)).href);
}

/** `Ns` below a minute, `Nm` for whole minutes, otherwise `Nm Ss`. */
export function formatTimeout(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;
	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

/** Styled text wrapped at `width`; every line keeps its own styling. */
export function wrapRows(text: string, width: number): string[] {
	return text.split("\n").flatMap((line) => wrapText(line, width));
}

/**
 * Washed rows (diff rows) wrapped at `width`, each padded to the width while its wash is still open and closed
 * afterwards, so the wash ends at the call width instead of running to the edge of the screen.
 */
export function washedRows(rows: readonly string[], width: number): string[] {
	return rows.flatMap((row) => wrapText(row, width).map((line) => `${fitLine(line, width)}\x1b[49m`));
}

/** `... (N earlier lines, ctrl+o to expand)` style hint: muted text with the key in `dim`. */
export function expandHint(theme: Theme, before: string, key: string): string {
	return `${theme.fg("muted", before)} ${theme.fg("dim", key)}${theme.fg("muted", " to expand")}${theme.fg("muted", ")")}`;
}
