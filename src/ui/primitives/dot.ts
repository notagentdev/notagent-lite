import type { Theme } from "../../config/index.ts";
import { oneLine } from "../text/sanitize.ts";

/** The state a block's status dot shows. */
export type DotState = "queued" | "running" | "success" | "error";

/** U+25CF BLACK CIRCLE, the status dot of every dot-style block. */
export const DOT = "●";

/**
 * The status dot: `dim` while queued or running, `success` or `error` once settled. A running dot is replaced
 * by a space during the hidden half of the blink, so the row keeps its width.
 */
export function statusDot(theme: Theme, state: DotState, blinkOn: boolean): string {
	switch (state) {
		case "queued":
			return theme.fg("dim", DOT);
		case "running":
			return blinkOn ? theme.fg("dim", DOT) : " ";
		case "success":
			return theme.fg("success", DOT);
		case "error":
			return theme.fg("error", DOT);
	}
}

/**
 * A tool name for display: first character upper-cased, nothing else changed (`context_fold` → `Context_fold`).
 * The name is expected neutralised already; line breaks are folded so a heading stays one row.
 */
export function displayName(name: string): string {
	const line = oneLine(name);
	return line.charAt(0).toUpperCase() + line.slice(1);
}

/** `dot + " " + bold(displayName(label))`; the label keeps the default foreground. */
export function dotHeading(theme: Theme, label: string, state: DotState, blinkOn: boolean): string {
	return `${statusDot(theme, state, blinkOn)} ${theme.bold(displayName(label))}`;
}

/** The header of message blocks (compaction, branch, skill, custom): always the static dim dot. */
export function badgeHeading(theme: Theme, label: string): string {
	return dotHeading(theme, label, "queued", true);
}
