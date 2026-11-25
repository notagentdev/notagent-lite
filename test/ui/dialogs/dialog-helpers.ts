import type { DialogContext } from "../../../src/ui/dialogs/dialog-kit.ts";
import { AppKeybindingsManager } from "../../../src/ui/keybindings.ts";
import { darkTheme } from "../helpers.ts";

/** A dialog context with the dark theme and the Linux default key bindings. */
export function dialogContext(): DialogContext {
	return {
		theme: darkTheme(),
		keybindings: new AppKeybindingsManager({ platform: { os: "linux", wsl: false }, readUserConfig: () => undefined }),
	};
}

/** Raw key input as a terminal sends it. */
export const KEY = {
	enter: "\r",
	escape: "\x1b",
	up: "\x1b[A",
	down: "\x1b[B",
	pageDown: "\x1b[6~",
	tab: "\t",
	backspace: "\x7f",
	ctrlD: "\x04",
	ctrlO: "\x0f",
	ctrlR: "\x12",
	ctrlS: "\x13",
	ctrlT: "\x14",
	ctrlU: "\x15",
	ctrlN: "\x0e",
	ctrlG: "\x07",
	ctrlLeft: "\x1b[1;5D",
	ctrlRight: "\x1b[1;5C",
	shiftL: "L",
} as const;

/** Types each character of a text as a separate key press. */
export function typeText(component: { handleInput(data: string): void }, text: string): void {
	for (const character of text) component.handleInput(character);
}
