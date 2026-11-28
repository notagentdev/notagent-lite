export {
	adaptTheme,
	type BuiltinThemeName,
	createBuiltinTheme,
	createTheme,
	DARK_THEME,
	LIGHT_THEME,
	loadThemeFile,
	parseThemeJson,
	type ResolvedColorValue,
	THEME_TOKENS,
	Theme,
	type ThemeOptions,
	type UiBg,
	type UiColor,
	type UiThemeJson,
	type UiThemeStyle,
	type UiToken,
	validateThemeJson,
} from "../config/index.ts";
export { CustomEditor, PROMPT_GLYPH, scrollBorder } from "./chrome/custom-editor.ts";
export {
	Footer,
	type FooterPrompt,
	type FooterState,
	type FooterUsage,
	lastRequestCacheHitRate,
} from "./chrome/footer.ts";
export { PendingMessages, type PendingMessagesState } from "./chrome/pending-messages.ts";
export { StartupHeader, type StartupInfo } from "./chrome/startup-header.ts";
export {
	type ChatCommand,
	CombinedProvider,
	type CommandSource,
	FileReferenceProvider,
	type FileSearch,
	SlashCommandProvider,
} from "./dialogs/autocomplete.ts";
export { type DialogContext, keyHint, rawKeyHint, typedText } from "./dialogs/dialog-kit.ts";
export { DialogOutcome, type DialogOutcomeOptions, type DialogTimeout } from "./dialogs/dialog-outcome.ts";
export { EditorDialog, type EditorDialogOptions, type ExternalEditResult } from "./dialogs/editor-dialog.ts";
export { goalMessageRenderer, goalToolRenderer, showGoalEditor, showGoalSelect } from "./dialogs/goal.ts";
export { InputDialog, type InputDialogOptions } from "./dialogs/input-dialog.ts";
export { ListSelector, type ListSelectorOptions } from "./dialogs/list-selector.ts";
export { LoginDialog, type LoginDialogOptions } from "./dialogs/login-dialog.ts";
export { mcpToolRenderer, showMcpLogin, showMcpMenu } from "./dialogs/mcp.ts";
export { type ModelOption, ModelSelector, type ModelSelectorOptions } from "./dialogs/model-selector.ts";
export { ScrollList, type ScrollListStats } from "./dialogs/scroll-list.ts";
export {
	type ConfirmDialogOptions,
	createConfirmDialog,
	SelectDialog,
	type SelectDialogOptions,
} from "./dialogs/select-dialog.ts";
export { formatAge, SessionSelector, type SessionSelectorOptions } from "./dialogs/session-selector.ts";
export { type SettingDefinition, SettingsSelector, type SettingsSelectorOptions } from "./dialogs/settings-selector.ts";
export {
	createLoginSelector,
	createThemeSelector,
	createThinkingSelector,
	createUserMessageSelector,
	type ForkCandidate,
	type LoginProvider,
	type LoginSelectorOptions,
	type ThemeSelectorOptions,
	type ThinkingSelectorOptions,
	type UserMessageSelectorOptions,
} from "./dialogs/simple-selectors.ts";
export { taskMessageRenderer, taskToolRenderer } from "./dialogs/tasks.ts";
export { layoutTree, TREE_FILTERS, type TreeFilter, type TreeRow } from "./dialogs/tree-model.ts";
export { TreeSelector, type TreeSelectorOptions } from "./dialogs/tree-selector.ts";
export { diffInfoLine, renderDiffRows, washedAddedRow } from "./diff/diff.ts";
export {
	AppKeybindingsManager,
	type AppKeybindingsOptions,
	appKeybindingDefinitions,
	isKeyId,
	type KeybindingPlatform,
	keybindingDefinitions,
	type ParsedKeybindings,
	parseKeybindingsConfig,
	usesWindowsKeybindings,
} from "./keybindings.ts";
export { ChatMarkdown, type MarkdownStats, type MarkdownStyle } from "./markdown/chat-markdown.ts";
export { formatJsonAnswer, normalizeHeadings } from "./markdown/transform.ts";
export { BorderedLoader } from "./shared/bordered-loader.ts";
export { DynamicBorder } from "./shared/dynamic-border.ts";
export {
	type ChatKeybindingHints,
	createKeybindingHints,
	formatKeyText,
	type KeyTextOptions,
} from "./shared/keybinding-hints.ts";
export { getHostKeybindings, keyboundTerminal, withHostKeybindings } from "./shared/keybinding-scope.ts";
export {
	type CompactionReason,
	type IndicatorOptions,
	type IndicatorState,
	renderIndicator,
} from "./status/indicator.ts";
export {
	type AnimationDemand,
	AnimationScheduler,
	BLINK_PERIOD_MS,
	type FrameClock,
	type FrameTime,
	mergeDemand,
	NO_ANIMATION,
	type TimerHost,
} from "./status/scheduler.ts";
export { fadeTowardBackground, SHIMMER_FRAME_MS, shimmer } from "./status/shimmer.ts";
export { StatusRegion } from "./status/status-region.ts";
export { formatDuration, formatLiveDuration, formatPreciseDuration, formatTokenCount } from "./text/format.ts";
export { sanitizeLine, sanitizeText } from "./text/sanitize.ts";
export { getActiveTheme, liveTheme, setActiveTheme } from "./theme/active-theme.ts";
export {
	type ChatEditorTheme,
	getEditorTheme,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
} from "./theme/component-themes.ts";
export { detectColorFgBgTheme, detectTerminalTheme, resolveThemeSetting } from "./theme/detect.ts";
export { getLanguageFromPath, highlightCode, supportsLanguage } from "./theme/highlight.ts";
export { type ChatEnvironment, type ChatKeys, chatKeysFrom, DEFAULT_CHAT_KEYS } from "./transcript/context.ts";
export type {
	AssistantItem,
	BashModeItem,
	BranchSummaryItem,
	CompactionItem,
	CompactionProgressItem,
	CustomItem,
	ExploreEntry,
	ExploreItem,
	ExploreToolName,
	ExploreTotals,
	NoticeItem,
	SkillItem,
	ToolItem,
	ToolResultData,
	TranscriptItem,
	UserItem,
} from "./transcript/items.ts";
export { Transcript, type TranscriptOptions, type TranscriptStats } from "./transcript/transcript.ts";
export type {
	AppKeybinding,
	CustomEditorOptions,
	KeybindingHints,
	KeybindingsConfig,
	KeybindingsManager,
	ReadonlyFooterDataProvider,
	Theme as ThemeContract,
	ThemeAppearance,
	ThemeBg,
	ThemeColor,
	ThemeColorValue,
	ThemeJson,
	ThemeStyle,
	ThemeToken,
} from "./types.ts";
