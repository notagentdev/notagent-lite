import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
	Color,
	Editor,
	EditorOptions,
	EditorTheme,
	Keybinding,
	KeybindingsConfig,
	KeyId,
	Loader,
	SelectItem,
	SelectListLayoutOptions,
	TerminalColorMode,
	TextAttributes,
	TUI,
	KeybindingsManager as TuiKeybindingsManager,
} from "@notagent-lite/tui";
import type { ProjectTrustOption, ProjectTrustStoreEntry, SourceInfo } from "../config/index.ts";

export type ThemeColor =
	| "accent"
	| "border"
	| "borderAccent"
	| "borderMuted"
	| "success"
	| "error"
	| "warning"
	| "muted"
	| "dim"
	| "text"
	| "thinkingText"
	| "scrollbarTrack"
	| "scrollbarThumb"
	| "searchMatchText"
	| "userMessageText"
	| "customMessageText"
	| "customMessageLabel"
	| "toolTitle"
	| "toolOutput"
	| "mdHeading"
	| "mdLink"
	| "mdLinkUrl"
	| "mdCode"
	| "mdCodeBlock"
	| "mdCodeBlockBorder"
	| "mdQuote"
	| "mdQuoteBorder"
	| "mdHr"
	| "mdListBullet"
	| "toolDiffAdded"
	| "toolDiffRemoved"
	| "toolDiffContext"
	| "syntaxComment"
	| "syntaxKeyword"
	| "syntaxFunction"
	| "syntaxVariable"
	| "syntaxString"
	| "syntaxNumber"
	| "syntaxType"
	| "syntaxOperator"
	| "syntaxPunctuation"
	| "thinkingOff"
	| "thinkingMinimal"
	| "thinkingLow"
	| "thinkingMedium"
	| "thinkingHigh"
	| "thinkingXhigh"
	| "thinkingMax"
	| "bashMode";
export type ThemeBg =
	| "selectedBg"
	| "searchMatchBg"
	| "userMessageBg"
	| "customMessageBg"
	| "toolPendingBg"
	| "toolSuccessBg"
	| "toolErrorBg";
export type ThemeToken = ThemeColor | ThemeBg;

type OptionalToken = "scrollbarTrack" | "scrollbarThumb" | "searchMatchBg" | "searchMatchText" | "thinkingMax";

export interface ThemeTokenDescriptor {
	slot: "foreground" | "background";
	description: string;
	fallback?: string;
}

export type ThemeTokenDescriptors = Readonly<Record<string, ThemeTokenDescriptor>>;

type RequiredToken = Exclude<ThemeToken, OptionalToken>;

export type ThemeColorValues<Value> = {
	[K in RequiredToken]: Value;
} & {
	[K in OptionalToken]?: Value;
};

export type ResolvedThemeColorValues<Value> = Record<ThemeToken, Value>;

export type ThemeColorValue = string | number;

export type ValidatedThemeJson = {
	/** JSON schema reference */
	$schema?: string;
	/** Theme name. Must not contain '/' because it is reserved for automatic light/dark theme settings. */
	name: string;
	/** Background the theme is designed for. Detected from the theme colors when omitted. */
	appearance?: "dark" | "light";
	/** Reusable color variables */
	vars?: Record<string, ThemeColorValue>;
	colors: ThemeColorValues<ThemeColorValue>;
	/** Optional colors for HTML export (defaults derived from userMessageBg if not specified) */
	export?: {
		pageBg?: ThemeColorValue;
		cardBg?: ThemeColorValue;
		infoBg?: ThemeColorValue;
	};
};

export type { ValidatedThemeJson as ThemeJson };

/**
 * Tokens are only accepted in their own slot, because "" (terminal default) means the default foreground
 * or background depending on the slot. Use `theme.colors[token]` to use a token's color in the other slot.
 */
export interface ThemeStyle extends TextAttributes {
	fg?: ThemeColor | Color;
	bg?: ThemeBg | Color;
}

export type ThemeJsonValidator = (label: string, json: unknown) => ValidatedThemeJson;

/** The background a theme is designed for. */
export type ThemeAppearance = TerminalTheme;

export interface ThemeInfo {
	name: string;
	path: string | undefined;
}

export type TerminalTheme = "dark" | "light";

export interface Theme {
	readonly name?: string;

	readonly sourcePath?: string;

	sourceInfo?: SourceInfo;

	/**
	 * The background the theme is designed for: declared in the theme JSON, detected from its colors,
	 * or, for themes without usable colors, the terminal's appearance.
	 */
	readonly appearance: ThemeAppearance;

	/**
	 * Concrete colors for all tokens. Tokens set to "" (terminal default) use the terminal's reported
	 * default colors, or a guess based on `appearance` when the terminal did not report them. Faint
	 * tokens are approximated by mixing their color toward the background.
	 */
	readonly colors: Readonly<Record<ThemeToken, Color>>;

	style(text: string, options: ThemeStyle): string;

	fg(color: ThemeColor, text: string): string;

	bg(color: ThemeBg, text: string): string;

	bold(text: string): string;

	italic(text: string): string;

	underline(text: string): string;

	inverse(text: string): string;

	strikethrough(text: string): string;

	/** Opening escape sequence for a foreground token. Faint tokens include SGR 2, which `\x1b[22m` closes. */
	getFgAnsi(color: ThemeColor): string;

	getBgAnsi(color: ThemeBg): string;

	getColorMode(): TerminalColorMode;

	getThinkingBorderColor(level: ThinkingLevel): (str: string) => string;

	getBashModeBorderColor(): (str: string) => string;
}

export type AppKeybinding =
	| "app.interrupt"
	| "app.clear"
	| "app.exit"
	| "app.suspend"
	| "app.thinking.cycle"
	| "app.thinking.save"
	| "app.model.cycleForward"
	| "app.model.cycleBackward"
	| "app.model.select"
	| "app.tools.expand"
	| "app.tasks.detach"
	| "app.thinking.toggle"
	| "app.session.toggleNamedFilter"
	| "app.editor.external"
	| "app.message.copy"
	| "app.message.followUp"
	| "app.message.dequeue"
	| "app.clipboard.pasteImage"
	| "app.session.new"
	| "app.session.tree"
	| "app.session.fork"
	| "app.session.resume"
	| "app.tree.foldOrUp"
	| "app.tree.unfoldOrDown"
	| "app.tree.editLabel"
	| "app.tree.toggleLabelTimestamp"
	| "app.session.togglePath"
	| "app.session.toggleSort"
	| "app.session.rename"
	| "app.session.delete"
	| "app.session.deleteNoninvasive"
	| "app.models.save"
	| "app.models.enableAll"
	| "app.models.clearAll"
	| "app.models.toggleProvider"
	| "app.models.reorderUp"
	| "app.models.reorderDown"
	| "app.tree.filter.default"
	| "app.tree.filter.noTools"
	| "app.tree.filter.userOnly"
	| "app.tree.filter.labeledOnly"
	| "app.tree.filter.all"
	| "app.tree.filter.cycleForward"
	| "app.tree.filter.cycleBackward";

export type AppKeybindings = { [K in AppKeybinding]: true };

declare module "@notagent-lite/tui" {
	interface Keybindings extends AppKeybindings {}
}

export interface KeybindingsManager extends Pick<TuiKeybindingsManager, keyof TuiKeybindingsManager> {
	reload(): void;

	getEffectiveConfig(): KeybindingsConfig;
}

export interface KeybindingsManagerStatic {
	create(agentDir?: string): KeybindingsManager;
}

export type { Keybinding, KeybindingsConfig, KeyId };

/**
 * Provides git branch and extension statuses - data not otherwise accessible to extensions.
 * Context usage on ctx.getContextUsage(), token stats on ctx.sessionManager.getEntries(), model info on ctx.model.
 */
export interface FooterDataProvider {
	/** Current git branch, null if not in repo, "detached" if detached HEAD */
	getGitBranch(): string | null;

	/** Extension status texts set via ctx.ui.setStatus() */
	getExtensionStatuses(): ReadonlyMap<string, string>;

	/** Subscribe to git branch changes. Returns unsubscribe function. */
	onBranchChange(callback: () => void): () => void;

	/** Internal: set extension status */
	setExtensionStatus(key: string, text: string | undefined): void;

	/** Internal: clear extension statuses */
	clearExtensionStatuses(): void;

	/** Number of unique providers with available models (for footer display) */
	getAvailableProviderCount(): number;

	/** Internal: update available provider count */
	setAvailableProviderCount(count: number): void;

	setCwd(cwd: string): void;

	/** Internal: cleanup */
	dispose(): void;
}

export type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

/** Read-only view for extensions - excludes setExtensionStatus, setAvailableProviderCount and dispose */
export interface ReadonlyFooterDataProvider
	extends Pick<
		FooterDataProvider,
		"getGitBranch" | "getExtensionStatuses" | "getAvailableProviderCount" | "onBranchChange"
	> {}

/**
 * Formats the host's configured keybindings for display.
 * Extensions should use these instead of importing `keyText`/`keyHint`: an import may resolve to another copy of
 * pi-coding-agent, which does not see the host's keybindings.
 */
export interface KeybindingHints {
	/** Configured keys for a keybinding id, for example `"ctrl+o"`. Empty when the id has no keys. */
	keyText(keybinding: Keybinding): string;

	/** Configured keys followed by a description, styled as a hint, for example `"ctrl+o to expand"`. */
	keyHint(keybinding: Keybinding, description: string): string;
}

export interface KeyTextFormatOptions {
	capitalize?: boolean;
}

export type FormatKeyText = (key: string, options?: KeyTextFormatOptions) => string;

export type KeyText = (keybinding: Keybinding) => string;

export type KeyDisplayText = (keybinding: Keybinding) => string;

export type KeyHint = (keybinding: Keybinding, description: string) => string;

export type RawKeyHint = (key: string, description: string) => string;

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export interface CustomEditor extends Pick<Editor, keyof Editor> {
	readonly embedWorkingStatus: boolean;

	actionHandlers: Map<AppKeybinding, () => void>;

	onEscape?: () => void;

	onCtrlD?: () => void;

	onPasteImage?: () => void;

	/** Handler for extension-registered shortcuts. Returns true if handled. */
	onExtensionShortcut?: (data: string) => boolean;

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void;

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void;

	handleInput(data: string): void;

	render(width: number): string[];
}

export interface CustomEditorConstructor {
	new (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions): CustomEditor;
}

export type StatusIndicatorKind = "working" | "retry" | "compaction" | "branchSummary";

export interface StatusIndicator extends Pick<Loader, keyof Loader> {
	readonly kind: StatusIndicatorKind;

	renderInBorder(width: number): string;

	renderSpinnerInBorder(width: number): string;

	dispose(): void;
}

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
};

export interface ExtensionInputOptions {
	tui?: TUI;
	timeout?: number;
	initialValue?: string;
	description?: string;
}

export interface ExtensionEditorOptions extends EditorOptions {
	description?: string;
}

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	description?: string;
}

export interface RenderDiffOptions {
	/** File path (unused, kept for API compatibility) */
	filePath?: string;
}

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export interface VisualTruncateResult {
	/** The visual lines to display */
	visualLines: readonly string[];
	/** Number of visual lines that were skipped (hidden) */
	skippedCount: number;
}

export interface VisualLinePreviewOptions {
	/** Styled text; may contain newlines. */
	text: string;
	maxVisualLines: number;
	/** Which visual lines to keep. The hint goes before kept end lines and after kept start lines. */
	keep: "start" | "end";
	/** Styled hint line for the given number of hidden visual lines. */
	formatHint: (hidden: number) => string;
}

export interface SelectSubmenuOptions {
	/** Enable type-to-search fuzzy filtering. */
	searchable?: boolean;
	/** Override the select list layout (column widths). */
	layout?: SelectListLayoutOptions;
}

/** One step in a {@link SteppedSubmenu}. */
export interface SteppedSubmenuStep {
	/** Unique key \u2014 the selected value is stored in the result context under this key. */
	key: string;
	/** Title shown at the top of the step. Receives prior selections. */
	title: string | ((context: Record<string, string>) => string);
	/** Description shown below the title. Receives prior selections. */
	description: string | ((context: Record<string, string>) => string);
	/** Build the option list for this step. Called fresh each time the step is shown. */
	options: (context: Record<string, string>) => SelectItem[];
	/** Optionally pre-select a value when entering this step. */
	preselect?: (context: Record<string, string>) => string | undefined;
	/** Enable type-to-search fuzzy filtering for this step. */
	searchable?: boolean;
	/** Override the select list layout (column widths) for this step. */
	layout?: SelectListLayoutOptions;
}

export type TrustSelection = Pick<ProjectTrustOption, "trusted" | "updates">;

export interface TrustSelectorOptions {
	cwd: string;
	savedDecision: ProjectTrustStoreEntry | null;
	projectTrusted: boolean;
	onSelect: (selection: TrustSelection) => void;
	onCancel: () => void;
}
