import { AsyncLocalStorage } from "node:async_hooks";
import { getKeybindings, KeybindingsManager, setKeybindings, type Terminal } from "@notagent-lite/tui";

import type { KeybindingsManager as AppKeybindingsManager } from "../types.ts";

type HostKeys = KeybindingsManager | AppKeybindingsManager;
const hostKeybindings = new AsyncLocalStorage<HostKeys>();

export function getHostKeybindings(): HostKeys {
	return hostKeybindings.getStore() ?? getKeybindings();
}

export function withHostKeybindings<T>(keys: HostKeys, run: () => T): T {
	return hostKeybindings.run(keys, run);
}

export function withRendererKeybindings<T>(keys: HostKeys, run: () => T): T {
	// The renderer's legacy input components read its global synchronously.
	// Limit the override to their input stack, including reentrant dispatch.
	if (!(keys instanceof KeybindingsManager)) return withHostKeybindings(keys, run);
	const previous = getKeybindings();
	setKeybindings(keys);
	try {
		return withHostKeybindings(keys, run);
	} finally {
		setKeybindings(previous);
	}
}

export function keyboundTerminal(terminal: Terminal, keys: KeybindingsManager): Terminal {
	return {
		start(onInput, onResize) {
			terminal.start((data) => withRendererKeybindings(keys, () => onInput(data)), onResize);
		},
		stop: terminal.stop.bind(terminal),
		restoreOnExit: terminal.restoreOnExit?.bind(terminal),
		drainInput: terminal.drainInput.bind(terminal),
		write: terminal.write.bind(terminal),
		writeChunks: terminal.writeChunks?.bind(terminal),
		onOutputReady: terminal.onOutputReady?.bind(terminal),
		drainOutput: terminal.drainOutput?.bind(terminal),
		get rows() {
			return terminal.rows;
		},
		get columns() {
			return terminal.columns;
		},
		get kittyProtocolActive() {
			return terminal.kittyProtocolActive;
		},
		moveBy: terminal.moveBy.bind(terminal),
		hideCursor: terminal.hideCursor.bind(terminal),
		showCursor: terminal.showCursor.bind(terminal),
		clearLine: terminal.clearLine.bind(terminal),
		clearFromCursor: terminal.clearFromCursor.bind(terminal),
		clearScreen: terminal.clearScreen.bind(terminal),
		setTitle: terminal.setTitle.bind(terminal),
		setProgress: terminal.setProgress.bind(terminal),
		setProgramStatus: terminal.setProgramStatus.bind(terminal),
	};
}
