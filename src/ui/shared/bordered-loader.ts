import { CancellableLoader, type Component, Container, Loader, Spacer, Text, type TUI } from "@notagent-lite/tui";
import type { KeybindingsManager, Theme } from "../types.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { createKeybindingHints } from "./keybinding-hints.ts";
import { getHostKeybindings, withRendererKeybindings } from "./keybinding-scope.ts";

/**
 * A loader between two `border` rules for extension dialogs, as pi draws it: the spinner in `accent`, the message
 * in `muted`, and when cancellable a `escape/ctrl+c cancel` hint. The spinner is the renderer's `Loader`, whose
 * frame timer runs from construction until `dispose()`.
 */
export class BorderedLoader implements Component {
	/** Aborted when the user cancels; never aborted for a loader that is not cancellable. */
	readonly signal: AbortSignal;
	private readonly container = new Container();
	private readonly loader: Loader;
	private readonly cancellable: CancellableLoader | undefined;
	private readonly keys: ReturnType<typeof getHostKeybindings>;

	constructor(
		tui: TUI,
		theme: Theme,
		message: string,
		options: { cancellable?: boolean; keybindings?: KeybindingsManager } = {},
	) {
		this.keys = options.keybindings ?? getHostKeybindings();
		const cancellable = options.cancellable ?? true;
		const border = (text: string) => theme.fg("border", text);
		const accent = (text: string) => theme.fg("accent", text);
		const muted = (text: string) => theme.fg("muted", text);
		this.cancellable = cancellable ? new CancellableLoader(tui, accent, muted, message) : undefined;
		this.loader = this.cancellable ?? new Loader(tui, accent, muted, message);
		this.signal = this.cancellable?.signal ?? new AbortController().signal;
		this.container.addChild(new DynamicBorder(border));
		this.container.addChild(this.loader);
		if (cancellable) {
			const hints = createKeybindingHints(theme, this.keys, process.platform === "darwin");
			this.container.addChild(new Spacer(1));
			this.container.addChild(new Text(hints.keyHint("tui.select.cancel", "cancel"), 1, 0));
		}
		this.container.addChild(new Spacer(1));
		this.container.addChild(new DynamicBorder(border));
	}

	set onAbort(handler: (() => void) | undefined) {
		if (this.cancellable) this.cancellable.onAbort = handler;
	}

	handleInput(data: string): void {
		withRendererKeybindings(this.keys, () => this.cancellable?.handleInput(data));
	}

	render(width: number): readonly string[] {
		return this.container.render(width);
	}

	invalidate(): void {
		this.container.invalidate();
	}

	/** Stops the spinner's timer. */
	dispose(): void {
		this.loader.stop();
	}
}
