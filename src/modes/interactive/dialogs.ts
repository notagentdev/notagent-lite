import {
	type Component,
	Container,
	isFocusable,
	type OverlayHandle,
	type OverlayOptions,
	type ProgramStatus,
	type TuiAltScreen,
	type TuiMainScreen,
} from "@notagent-lite/tui";
import type { AnimationDemand } from "../../ui/index.ts";

export type DisposableComponent = Component & { dispose?(): void };
export type Blocked = { kind: NonNullable<ProgramStatus["kind"]>; message: string };
type DialogComponent = DisposableComponent & { animationDemand?(): AnimationDemand; checkExpiry?(): void };
interface Dialog {
	component?: DialogComponent;
	focusTarget?: Component;
	blocked?: Blocked;
	overlay?: OverlayHandle;
	inline: boolean;
	cancel(): void;
}

export class Dialogs {
	readonly slot = new Container();
	private readonly tui: TuiAltScreen | TuiMainScreen;
	private readonly changed: () => void;
	private readonly opened: (blocked?: Blocked) => void;
	private readonly stack: Dialog[] = [];
	private readonly inlineTargets = new WeakSet<Component>();
	private editor: Component | undefined;
	private closed = false;

	constructor(tui: TuiAltScreen | TuiMainScreen, changed: () => void, opened: (blocked?: Blocked) => void) {
		this.tui = tui;
		this.changed = changed;
		this.opened = opened;
	}

	setEditor(editor: Component): void {
		this.editor = editor;
		this.inlineTargets.add(editor);
		this.update();
	}

	get blocked(): Blocked | undefined {
		return this.stack.findLast((dialog) => dialog.blocked)?.blocked;
	}

	get active(): boolean {
		return this.stack.length > 0;
	}

	checkExpiry(): void {
		for (const { component } of [...this.stack]) component?.checkExpiry?.();
	}

	animationDemands(): AnimationDemand[] {
		return this.stack.flatMap(({ component }) => {
			const demand = component?.animationDemand?.();
			return demand ? [demand] : [];
		});
	}

	open<T>(
		factory: (done: (value: T) => void) => DialogComponent | Promise<DialogComponent>,
		cancel: () => T,
		options: {
			blocked?: Blocked;
			signal?: AbortSignal;
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		} = {},
	): Promise<T> {
		if (this.closed || options.signal?.aborted) return Promise.resolve().then(cancel);
		const result = Promise.withResolvers<T>();
		let settled = false;
		const finish = (value: T) => {
			if (settled) return;
			settled = true;
			try {
				this.remove(dialog);
				result.resolve(value);
			} catch (error) {
				result.reject(error);
			}
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			try {
				this.remove(dialog);
				result.reject(error);
			} catch (cleanup) {
				result.reject(new AggregateError([error, cleanup], "Dialog and cleanup failed"));
			}
		};
		const dialog: Dialog = {
			inline: !options.overlay,
			blocked: options.blocked,
			cancel: () => {
				try {
					finish(cancel());
				} catch (error) {
					fail(error);
				}
			},
		};
		this.stack.push(dialog);
		const signal = options.signal;
		signal?.addEventListener("abort", dialog.cancel, { once: true });
		void result.promise.then(
			() => signal?.removeEventListener("abort", dialog.cancel),
			() => signal?.removeEventListener("abort", dialog.cancel),
		);
		const mount = (component: DialogComponent) => {
			if (settled) {
				component.dispose?.();
				return;
			}
			dialog.component = component;
			if (dialog.inline) {
				dialog.focusTarget = captureInput(component);
				this.inlineTargets.add(dialog.focusTarget);
			}
			let nonCapturing = false;
			if (options.overlay) {
				const getOptions = options.overlayOptions;
				// The renderer retains the options object and reads it when resolving each frame.
				const overlayOptions = typeof getOptions === "function" ? dynamicOptions(getOptions) : getOptions;
				nonCapturing = overlayOptions?.nonCapturing === true;
				dialog.overlay = this.tui.showOverlay(component, overlayOptions);
				options.onHandle?.(dialog.overlay);
			}
			this.update();
			if (!settled && (!nonCapturing || dialog.blocked)) this.opened(dialog.blocked);
		};
		try {
			const component = factory(finish);
			if (component instanceof Promise) void component.then(mount).catch(fail);
			else mount(component);
		} catch (error) {
			fail(error);
		}
		return result.promise;
	}

	reset(): void {
		for (const dialog of [...this.stack].reverse()) dialog.cancel();
	}

	close(): void {
		this.closed = true;
		this.reset();
	}

	private remove(dialog: Dialog): void {
		const index = this.stack.indexOf(dialog);
		if (index < 0) return;
		this.stack.splice(index, 1);
		try {
			dialog.overlay?.hide();
			dialog.component?.dispose?.();
		} finally {
			this.update();
		}
	}

	private update(): void {
		const slot = this.stack.findLast((dialog) => dialog.focusTarget)?.focusTarget ?? this.editor;
		const previous = this.slot.children[0];
		if (previous !== slot) {
			this.slot.clear();
			if (slot) this.slot.addChild(slot);
		}
		const focused = this.tui.getFocusedComponent();
		if (!focused || (focused !== slot && this.inlineTargets.has(focused))) this.tui.setFocus(slot ?? null);
		this.changed();
	}
}

// Fullscreen keeps scroll keys with the focused dialog, including extension components.
function captureInput(component: Component): Component {
	const focusable = isFocusable(component) ? component : undefined;
	return Object.assign(
		{
			capturesViewportInput: true,
			get wantsKeyRelease() {
				return component.wantsKeyRelease;
			},
			get focused() {
				return focusable?.focused ?? false;
			},
			set focused(value: boolean) {
				if (focusable) focusable.focused = value;
			},
			render: (width: number) => component.render(width),
			invalidate: () => component.invalidate(),
		},
		component.handleInput ? { handleInput: component.handleInput.bind(component) } : {},
		component.handleMouse ? { handleMouse: component.handleMouse.bind(component) } : {},
	);
}

function dynamicOptions(options: () => OverlayOptions): OverlayOptions {
	return {
		get width() {
			return options().width;
		},
		get minWidth() {
			return options().minWidth;
		},
		get maxHeight() {
			return options().maxHeight;
		},
		get anchor() {
			return options().anchor;
		},
		get offsetX() {
			return options().offsetX;
		},
		get offsetY() {
			return options().offsetY;
		},
		get row() {
			return options().row;
		},
		get col() {
			return options().col;
		},
		get margin() {
			return options().margin;
		},
		get visible() {
			return options().visible;
		},
		get nonCapturing() {
			return options().nonCapturing;
		},
	};
}
