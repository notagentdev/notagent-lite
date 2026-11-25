import { decodeKittyPrintable, isKeyRelease, type Keybinding } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import type { AppKeybindingsManager } from "../keybindings.ts";
import { styleKeyHint } from "../shared/keybinding-hints.ts";
import { blankRow, fitLine, textRows } from "../text/layout.ts";

/** What every selector and dialog draws and reads keys with. */
export interface DialogContext {
	readonly theme: Theme;
	readonly keybindings: AppKeybindingsManager;
}

/** `ctrl+o to expand` style: the configured keys in `dim`, the description in `muted`. */
export function keyHint(ctx: DialogContext, keybinding: Keybinding, description: string): string {
	return rawKeyHint(ctx, ctx.keybindings.keyText(keybinding), description);
}

/** A hint for a literal key text such as `↑↓`. */
export function rawKeyHint(ctx: DialogContext, keys: string, description: string): string {
	return styleKeyHint(ctx.theme, keys, description);
}

/** A bold `accent` title in column 1. */
export function titleRows(ctx: DialogContext, title: string, width: number): string[] {
	return textRows(ctx.theme.fg("accent", ctx.theme.bold(title)), 1, width);
}

/** Hints separated by two spaces, wrapped in column 1. */
export function hintRows(hints: readonly string[], width: number): string[] {
	return textRows(hints.join("  "), 1, width);
}

/**
 * A dialog between two `border` rules with a blank row inside each: the frame every selector and dialog of the
 * interactive mode uses. Every row is fitted to the width.
 */
export function framedRows(ctx: DialogContext, width: number, body: readonly string[]): string[] {
	const border = ctx.theme.fg("border", "─".repeat(Math.max(0, width)));
	return [border, blankRow(width), ...body, blankRow(width), border].map((row) => fitLine(row, width));
}

/**
 * The text a key press types, or undefined for a non-printing key: plain input without control characters, or a
 * printable key reported by the Kitty keyboard protocol. Key releases type nothing.
 */
export function typedText(data: string): string | undefined {
	if (isKeyRelease(data)) return undefined;
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	return data.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(data) ? data : undefined;
}
