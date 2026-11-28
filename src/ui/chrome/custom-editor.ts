import { Editor, sliceByColumn, type TUI, visibleWidth } from "@notagent-lite/tui";
import { withRendererKeybindings } from "../shared/keybinding-scope.ts";
import type { ChatEditorTheme } from "../theme/component-themes.ts";
import type {
	AppKeybinding,
	CustomEditor as CustomEditorContract,
	CustomEditorOptions,
	KeybindingsManager,
	StatusIndicator,
} from "../types.ts";

/** U+276F, the editor prompt. */
export const PROMPT_GLYPH = "❯";

/** Horizontal padding of the editor: the `editorPaddingX` setting (0) plus 2. */
const DEFAULT_PADDING_X = 2;

/**
 * The prompt editor with pi's public surface (extensions subclass it): app key bindings dispatched to registered
 * handlers, `❯` in the first padding column of the first visible row, `─── ↑ N more ` scroll borders, and the
 * `bashMode` border while the draft is a `!` command.
 */
export class CustomEditor extends Editor implements CustomEditorContract {
	readonly embedWorkingStatus: boolean;
	actionHandlers = new Map<AppKeybinding, () => void>();
	onEscape?: () => void;
	onCtrlD?: () => void;
	onPasteImage?: () => void;
	onTaskDetach?: () => boolean;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	onExtensionShortcut?: (data: string) => boolean;
	private readonly keybindings: KeybindingsManager;
	private readonly prompt: (text: string) => string;
	private readonly bashModeBorderColor: ((text: string) => string) | undefined;
	private workingStatusIndicator: StatusIndicator | undefined;

	constructor(tui: TUI, theme: ChatEditorTheme, keybindings: KeybindingsManager, options: CustomEditorOptions = {}) {
		super(tui, theme, { ...options, paddingX: options.paddingX ?? DEFAULT_PADDING_X });
		this.keybindings = keybindings;
		this.embedWorkingStatus = options.embedWorkingStatus ?? false;
		this.prompt = theme.prompt ?? ((text) => text);
		this.bashModeBorderColor = theme.bashModeBorderColor;
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	/** Register a handler for an app action. */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		const firstRow = lines[1];
		// The first padding column of the first visible row holds the prompt; the draft and cursor stay untouched.
		if (firstRow?.startsWith(" ")) lines[1] = this.prompt(PROMPT_GLYPH) + firstRow.slice(1);
		return lines;
	}

	override handleInput(data: string): void {
		if (this.onExtensionShortcut?.(data)) return;
		const keys = this.keybindings;
		// Page keys move an open autocomplete menu before app actions run.
		if (
			this.isShowingAutocomplete() &&
			(keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown"))
		) {
			withRendererKeybindings(keys, () => super.handleInput(data));
			return;
		}
		if (keys.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}
		if (keys.matches(data, "app.interrupt")) {
			const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
			if (!this.isShowingAutocomplete() && handler) handler();
			else withRendererKeybindings(keys, () => super.handleInput(data));
			return;
		}
		if (keys.matches(data, "app.exit") && this.getText().length === 0) {
			(this.onCtrlD ?? this.actionHandlers.get("app.exit"))?.();
			return;
		}
		// Explicit history bindings take precedence over app actions while the editor is focused.
		if (keys.matches(data, "tui.editor.historyPrevious") || keys.matches(data, "tui.editor.historyNext")) {
			withRendererKeybindings(keys, () => super.handleInput(data));
			return;
		}
		if (keys.matches(data, "app.tasks.detach") && this.onTaskDetach?.()) return;
		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && keys.matches(data, action)) {
				handler();
				return;
			}
		}
		withRendererKeybindings(keys, () => super.handleInput(data));
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const status = this.embedWorkingStatus
			? this.workingStatusIndicator?.renderInBorder(Math.max(1, width - 5))
			: undefined;
		if (status !== undefined && visibleWidth(status) > 0 && width >= visibleWidth(status) + 5) {
			return this.statusBorder(status, width, hiddenLineCount);
		}
		return this.border(hiddenLineCount > 0 ? scrollBorder("↑", hiddenLineCount, width) : "─".repeat(width));
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		return this.border(hiddenLineCount > 0 ? scrollBorder("↓", hiddenLineCount, width) : "─".repeat(width));
	}

	/** `── <status> ─…`, with `── ↑ N more ` after the status when rows are hidden above and it fits. */
	private statusBorder(status: string, width: number, hiddenLineCount: number): string {
		const tailWidth = width - 3 - visibleWidth(status);
		const overflow = hiddenLineCount > 0 ? `── ↑ ${hiddenLineCount} more ` : "";
		const label = 1 + visibleWidth(overflow) <= tailWidth ? overflow : "";
		return this.border("── ") + status + this.border(` ${label}${"─".repeat(tailWidth - 1 - visibleWidth(label))}`);
	}

	private border(text: string): string {
		const bashMode = this.bashModeBorderColor !== undefined && this.getText().trimStart().startsWith("!");
		return bashMode && this.bashModeBorderColor ? this.bashModeBorderColor(text) : this.borderColor(text);
	}
}

/** `─── ↑ N more ` followed by `─` to the width; cut and ended with `...` when the width is too small. */
export function scrollBorder(direction: "↑" | "↓", hiddenLineCount: number, width: number): string {
	const indicator = `─── ${direction} ${hiddenLineCount} more `;
	const indicatorWidth = visibleWidth(indicator);
	if (indicatorWidth <= width) return indicator + "─".repeat(width - indicatorWidth);
	const ellipsis = "...".slice(0, Math.max(0, width));
	return sliceByColumn(indicator, 0, width - ellipsis.length, true) + ellipsis;
}
