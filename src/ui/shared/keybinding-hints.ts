import type { Keybinding, KeybindingsManager } from "@notagent-lite/tui";
import type { KeybindingHints, Theme } from "../types.ts";

export interface KeyTextOptions {
	/** `Alt+Up` instead of `alt+up`. */
	readonly capitalize?: boolean;
	/** Shows `alt` as `option`, as macOS labels the key. */
	readonly macOS?: boolean;
}

/** A key description for display: parts joined by `+`, alternatives by `/`, `alt` named `option` on macOS. */
export function formatKeyText(key: string, options: KeyTextOptions = {}): string {
	const formatPart = (part: string) => {
		const named = options.macOS && part.toLowerCase() === "alt" ? "option" : part;
		return options.capitalize ? named.charAt(0).toUpperCase() + named.slice(1) : named;
	};
	return key
		.split("/")
		.map((alternative) => alternative.split("+").map(formatPart).join("+"))
		.join("/");
}

/** The configured keys of an action for display, alternatives joined by `/`. */
export function formatKeys(keys: readonly string[], options: KeyTextOptions = {}): string {
	return formatKeyText(keys.join("/"), options);
}

/** A hint as every surface draws it: the keys in `dim`, the description in `muted`. */
export function styleKeyHint(theme: Pick<Theme, "fg">, keys: string, description: string): string {
	return theme.fg("dim", keys) + theme.fg("muted", ` ${description}`);
}

/** The pi helpers `keyText`, `keyHint`, `keyDisplayText` and `rawKeyHint`, bound to a theme and key bindings. */
export interface ChatKeybindingHints extends KeybindingHints {
	/** Configured keys, capitalised: `Option+Up`. */
	keyDisplayText(keybinding: Keybinding): string;
	/** A literal key followed by a description, styled as a hint. */
	rawKeyHint(key: string, description: string): string;
}

/**
 * Hint helpers for the host's key bindings: the key in `dim`, the description in `muted`, so a hint reads
 * `ctrl+o to expand`. Unbound keybindings give an empty key text.
 */
export function createKeybindingHints(
	theme: Pick<Theme, "fg">,
	keybindings: Pick<KeybindingsManager, "getKeys">,
	macOS: boolean,
): ChatKeybindingHints {
	const keys = (keybinding: Keybinding, capitalize: boolean) =>
		formatKeys(keybindings.getKeys(keybinding), { capitalize, macOS });
	const hint = (key: string, description: string) => styleKeyHint(theme, key, description);
	return {
		keyText: (keybinding) => keys(keybinding, false),
		keyDisplayText: (keybinding) => keys(keybinding, true),
		keyHint: (keybinding, description) => hint(keys(keybinding, false), description),
		rawKeyHint: (key, description) => hint(formatKeyText(key, { macOS }), description),
	};
}
