import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ScrollViewScrollbar, TerminalCapabilities, WheelScrollLines } from "@notagent-lite/tui";
import type { ExtensionMode, ExtensionUIContext, LoadExtensionsResult } from "../extensions/index.ts";

import type { ExperimentalFeature, ExperimentalSettings } from "./experimental.ts";

export interface CompactionModelOverride {
	reserveTokens?: number;
	keepRecentTokens?: number;
}

export interface CompactionSettings {
	enabled?: boolean;
	reserveTokens?: number;
	keepRecentTokens?: number;
	/** Per-model overrides keyed by exact "provider/modelId" strings. */
	modelOverrides?: Record<string, CompactionModelOverride>;
}

export interface BranchSummarySettings {
	/** Tokens reserved for the prompt and LLM response. */
	reserveTokens?: number;
	/** When true, skips the "Summarize branch?" prompt and defaults to no summary. */
	skipPrompt?: boolean;
}

export interface ProviderRetrySettings {
	/** SDK or provider request timeout in milliseconds. */
	timeoutMs?: number;
	/** SDK or provider retry attempts. */
	maxRetries?: number;
	/** Maximum server-requested delay before failing. */
	maxRetryDelayMs?: number;
}

export interface RetrySettings {
	enabled?: boolean;
	maxRetries?: number;
	/** Exponential backoff base delay in milliseconds: 2s, 4s, 8s. */
	baseDelayMs?: number;
	maxAgentDelayMs?: number;
	provider?: ProviderRetrySettings;
}

export interface TerminalSettings {
	/** Show images when the terminal supports them. */
	showImages?: boolean;
	/** Preferred inline image width in terminal cells. */
	imageWidthCells?: number;
	/** Rows retained on regular-mode replay. Unset uses the terminal default. Zero is unlimited. */
	resizeReflowMaxRows?: number;
	/** Clear empty rows when content shrinks. */
	clearOnShrink?: boolean;
	/** Show OSC 9;4 terminal progress indicators. */
	showTerminalProgress?: boolean;
	hyperlinks?: boolean | "auto";
	images?: "kitty" | "iterm2" | "auto" | false;
	trueColor?: boolean | "auto";
}

export interface ImageSettings {
	/** Resize images to 2000x2000 maximum for better model compatibility. */
	autoResize?: boolean;
	/** When true, prevents all images from being sent to LLM providers. */
	blockImages?: boolean;
}

export interface ThinkingBudgetsSettings {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export interface MarkdownSettings {
	codeBlockIndent?: string;
	mermaid?: "off" | "final" | "streaming";
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean;
}

export type PackageSource =
	| string
	| {
			source: string;
			/** When false, start empty and only apply explicit resource patterns. */
			autoload?: boolean;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

/** Must match `ClaudeHookSources` in `src/hooks`. */
export interface ClaudeHookSettings {
	/** Hooks in `settings.json` of the Claude Code configuration directory. */
	user?: boolean;
	/** Hooks in `.claude/settings.json` and `.claude/settings.local.json` of a trusted project. */
	project?: boolean;
	/** Directories of Claude Code plugins whose hooks run. */
	plugins?: string[];
}

export type CodemodeMode = "on" | "only";

export interface CodemodeSettings {
	mode?: CodemodeMode;
	inlineBudget?: number;
}

export type HistorySettings = {
	persistence: "save-all" | "none";
	maxBytes: number;
};

export type NotificationSettings = {
	enabled: boolean;
	method: "auto" | "osc9" | "osc777" | "bel";
	condition: "unfocused" | "always";
};

export interface Settings {
	history?: Partial<HistorySettings>;
	notifications?: Partial<NotificationSettings>;
	codemode?: CodemodeSettings;

	/** Name a new session from its first prompt with one small model request. Default: true. */
	autoSessionName?: boolean;

	/** List the files that a shell command changed below its output. Default: true. */
	shellFileChanges?: boolean;

	/** Guide the model to make small, mechanical file changes in the shell. Default: false. */
	shellEdits?: boolean;

	/**
	 * Which hooks of a Claude Code installation run here too: those of the user's and the project's Claude Code
	 * settings, and those of the plugins in the listed directories. Default: none.
	 */
	claudeHooks?: ClaudeHookSettings;

	/** JSON Schema reference. */
	$schema?: string;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ModelThinkingLevel;
	/** Per-model default thinking level overrides keyed by "provider/modelId". */
	modelThinkingLevels?: Record<string, ModelThinkingLevel>;
	transport?: "auto" | "sse" | "websocket" | "websocket-cached";
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	compaction?: CompactionSettings;
	/** Enable the context_fold tool and fold projection (global). */
	contextFolding?: boolean;
	/** Fold finished work automatically when a context reminder goes unanswered (global). */
	automaticFolding?: boolean;
	experimental?: Partial<ExperimentalSettings>;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettings;
	hideThinkingBlock?: boolean;
	/** Show cache cost and provider recovery notices. */
	showCacheMissNotices?: boolean;
	/** Command for Ctrl+G external editor; takes precedence over VISUAL and EDITOR. */
	externalEditor?: string;
	/** Custom shell path, for example for Cygwin on Windows, with support for leading ~ expansion. */
	shellPath?: string;
	/** When true, hide all startup output. When "header", keep only the startup header. */
	quietStartup?: boolean | "header";
	/** Global setting only. */
	defaultProjectTrust?: "ask" | "always" | "never";
	/** Prefix prepended to every bash command, for example to enable shell aliases. */
	shellCommandPrefix?: string;
	/** Command used for npm package lookup and installation, in argv form such as ["mise", "exec", "node@20", "--", "npm"]. */
	npmCommand?: string[];
	/** npm or git package sources, as strings or objects with resource filtering. */
	packages?: PackageSource[];
	/** Local extension file paths or directories. */
	extensions?: string[];
	skills?: string[];
	/** Local prompt template file paths or directories. */
	prompts?: string[];
	/** Local theme file paths or directories. */
	themes?: string[];
	/** Register skills as /skill:name commands. */
	enableSkillCommands?: boolean;
	terminal?: TerminalSettings;
	images?: ImageSettings;
	/** Model patterns for cycling, in the same format as the --models CLI flag. */
	enabledModels?: string[];
	/** Initial tool selection. Plain names replace the inherited selection; +name and -name entries add or remove tools. */
	defaultTools?: string[];
	/** Action for double-escape with an empty editor. */
	doubleEscapeAction?: "fork" | "tree" | "none";
	/** Default filter when opening /tree. */
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
	/** Custom token budgets for thinking levels. */
	thinkingBudgets?: ThinkingBudgetsSettings;
	/** Horizontal padding for the input editor. */
	editorPaddingX?: number;
	/** Horizontal padding for transcript content. */
	outputPad?: 0 | 1;
	/** Maximum visible items in the autocomplete dropdown. */
	autocompleteMaxVisible?: number;
	/** Show the terminal cursor while still positioning it for IME. */
	showHardwareCursor?: boolean;
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	/** Custom session storage directory, in the same format as the --session-dir CLI flag. */
	sessionDir?: string;
	/** Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients. */
	httpProxy?: string;
	/** HTTP header or body idle timeout in milliseconds; 0 or "disabled" disables it. */
	httpIdleTimeoutMs?: number | "disabled";
	/** WebSocket connect or open handshake timeout in milliseconds; 0 or "disabled" disables it. */
	websocketConnectTimeoutMs?: number | "disabled";
	tuiMode?: "regular" | "fullscreen";
	/** No effect in regular TUI mode. */
	fullscreenExitOutput?: "transcript" | "resume-hint";
	/** No effect in regular TUI mode. */
	fullscreenScrollbar?: "auto" | "always" | "hidden";
	/** No effect in regular TUI mode. */
	fullscreenCopyOnSelect?: boolean;
	/** Lines scrolled per wheel event in fullscreen mode; numeric values are clamped from 1 to 100. */
	fullscreenWheelScrollLines?: number | "auto";
}

export type MermaidRenderingMode = NonNullable<MarkdownSettings["mermaid"]>;

export type DefaultProjectTrust = NonNullable<Settings["defaultProjectTrust"]>;

export type QuietStartup = NonNullable<Settings["quietStartup"]>;

export type TransportSetting = NonNullable<Settings["transport"]>;

export type FullscreenExitOutput = NonNullable<Settings["fullscreenExitOutput"]>;

export type TuiMode = NonNullable<Settings["tuiMode"]>;

export type SourceScope = "user" | "project" | "temporary";

export type SourceOrigin = "package" | "top-level";

export interface SourceInfo {
	path: string;
	source: string;
	scope: SourceScope;
	origin: SourceOrigin;
	baseDir?: string;
	changelogPath?: string;
}

export interface SourcePackageIdentity {
	source: string;
	scope: SourceScope;
}

export type AppMode = "interactive" | "print" | "json" | "rpc";

export interface ResolveProjectTrustedOptions {
	cwd: string;
	trustStore: ProjectTrustStore;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	extensionsResult?: LoadExtensionsResult;
	projectTrustContext: ProjectTrustContext;
	onExtensionError?: (message: string) => void;
}

export type ProjectTrustDecision = boolean | null;

export interface ProjectTrustStoreEntry {
	path: string;
	decision: boolean;
}

export interface ProjectTrustUpdate {
	path: string;
	decision: ProjectTrustDecision;
}

export interface ProjectTrustOption {
	label: string;
	trusted: boolean;
	updates: ProjectTrustUpdate[];
	savedPath?: string;
}

/**
 * Synchronous interface for callers that already have a trust snapshot.
 * The file-backed TrustStore resolves and persists decisions asynchronously via
 * resolveProjectTrust, isProjectTrusted, and setProjectTrust.
 */
export interface ProjectTrustStore {
	get(cwd: string): ProjectTrustDecision;

	getEntry(cwd: string): ProjectTrustStoreEntry | null;

	set(cwd: string, decision: ProjectTrustDecision): void;

	setMany(decisions: ProjectTrustUpdate[]): void;
}

export interface ProjectTrustEvent {
	type: "project_trust";
	cwd: string;
}

export type ProjectTrustEventDecision = "yes" | "no" | "undecided";

export interface ProjectTrustEventResult {
	trusted: ProjectTrustEventDecision;
	remember?: boolean;
}

export interface ProjectTrustContext {
	cwd: string;
	mode: ExtensionMode;
	hasUI: boolean;
	ui: Pick<ExtensionUIContext, "select" | "confirm" | "input" | "notify">;
}

export type ProjectTrustHandler = (
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
) => Promise<ProjectTrustEventResult> | ProjectTrustEventResult;

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

export type CacheWarmingMode = "off" | "streaming" | "idle";
export type SessionShareDestination = "auto" | "gist" | "radius";

export interface SettingsManager {
	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings;

	getExperimentalSettings(): ExperimentalSettings;
	setExperimentalFeature(name: ExperimentalFeature, enabled: boolean): void;

	getCodemodeSettings(): Required<CodemodeSettings>;

	getGlobalSettings(): Settings;

	getProjectSettings(): Settings;

	isProjectTrusted(): boolean;

	setProjectTrusted(trusted: boolean): void;

	reload(): Promise<void>;

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void;

	flush(): Promise<void>;

	drainErrors(): SettingsError[];

	getLastChangelogVersion(): string | undefined;

	setLastChangelogVersion(version: string): void;

	getExtensionChangelogVersion(key: string): string | undefined;

	setExtensionChangelogVersion(key: string, version: string): void;

	getSessionDir(): string | undefined;

	getDefaultProvider(): string | undefined;

	getDefaultModel(): string | undefined;

	setDefaultProvider(provider: string): void;

	setDefaultModel(modelId: string): void;

	setDefaultModelAndProvider(provider: string, modelId: string): void;

	getSteeringMode(): "all" | "one-at-a-time";

	setSteeringMode(mode: "all" | "one-at-a-time"): void;

	getFollowUpMode(): "all" | "one-at-a-time";

	setFollowUpMode(mode: "all" | "one-at-a-time"): void;

	getThemeSetting(): string | undefined;

	getTheme(): string | undefined;

	setTheme(theme: string): void;

	getDefaultThinkingLevel(): ThinkingLevel | undefined;

	setDefaultThinkingLevel(level: ThinkingLevel): void;

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined;

	getAllModelThinkingLevels(): Record<string, ThinkingLevel>;

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void;

	removeModelThinkingLevel(provider: string, modelId: string): void;

	getTransport(): TransportSetting;

	setTransport(transport: TransportSetting): void;

	getSessionShareDestination(): SessionShareDestination;

	setSessionShareDestination(destination: SessionShareDestination): void;

	getCompactionEnabled(): boolean;

	getContextFolding(): boolean;

	setContextFolding(enabled: boolean): void;

	getAutomaticFolding(): boolean;

	setAutomaticFolding(enabled: boolean): void;

	setCompactionEnabled(enabled: boolean): void;

	getCompactionReserveTokens(model?: Pick<Model<string>, "provider" | "id">): number;

	getCompactionKeepRecentTokens(model?: Pick<Model<string>, "provider" | "id">): number;

	/** Resolve each token setting through model override, ordinary setting, then built-in default. */
	getCompactionSettings(model?: Pick<Model<string>, "provider" | "id">): {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens: number;
	};

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean };

	getBranchSummarySkipPrompt(): boolean;

	getRetryEnabled(): boolean;

	setRetryEnabled(enabled: boolean): void;

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number };

	getHttpIdleTimeoutMs(): number;

	/** The value from the settings, or undefined when none is set. */
	getConfiguredHttpIdleTimeoutMs(): number | undefined;

	setHttpIdleTimeoutMs(timeoutMs: number): void;

	/** Read from global settings only because warming costs money. */
	getCacheWarmingMode(): CacheWarmingMode;

	setCacheWarmingMode(mode: CacheWarmingMode): void;

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number };

	getWebSocketConnectTimeoutMs(): number | undefined;

	getHideThinkingBlock(): boolean;

	getShowCacheMissNotices(): boolean;

	getExternalEditorCommand(): string;

	setHideThinkingBlock(hide: boolean): void;

	setShowCacheMissNotices(show: boolean): void;

	getShellPath(): string | undefined;

	setShellPath(path: string | undefined): void;

	getQuietStartup(): QuietStartup;

	setQuietStartup(quiet: QuietStartup): void;

	getDefaultProjectTrust(): DefaultProjectTrust;

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void;

	getShellCommandPrefix(): string | undefined;

	setShellCommandPrefix(prefix: string | undefined): void;

	getNpmCommand(): string[] | undefined;

	setNpmCommand(command: string[] | undefined): void;

	getCollapseChangelog(): boolean;

	setCollapseChangelog(collapse: boolean): void;

	getEnableInstallTelemetry(): boolean;

	setEnableInstallTelemetry(enabled: boolean): void;

	getEnableAnalytics(): boolean;

	getTrackingId(): string | undefined;

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void;

	getPackages(): PackageSource[];

	setPackages(packages: PackageSource[]): void;

	setProjectPackages(packages: PackageSource[]): void;

	getExtensionPaths(): string[];

	setExtensionPaths(paths: string[]): void;

	setProjectExtensionPaths(paths: string[]): void;

	getSkillPaths(): string[];

	setSkillPaths(paths: string[]): void;

	setProjectSkillPaths(paths: string[]): void;

	getPromptTemplatePaths(): string[];

	setPromptTemplatePaths(paths: string[]): void;

	setProjectPromptTemplatePaths(paths: string[]): void;

	getThemePaths(): string[];

	setThemePaths(paths: string[]): void;

	setProjectThemePaths(paths: string[]): void;

	getEnableSkillCommands(): boolean;

	setEnableSkillCommands(enabled: boolean): void;

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined;

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities>;

	getShowImages(): boolean;

	setShowImages(show: boolean): void;

	getImageWidthCells(): number;

	setImageWidthCells(width: number): void;

	getTerminalResizeReflowMaxRows(): number | undefined;

	getClearOnShrink(): boolean;

	setClearOnShrink(enabled: boolean): void;

	getShowTerminalProgress(): boolean;

	setShowTerminalProgress(enabled: boolean): void;

	getTuiMode(): TuiMode;

	setTuiMode(mode: TuiMode): void;

	getFullscreenExitOutput(): FullscreenExitOutput;
	getHistorySettings(): HistorySettings;
	setHistoryPersistence(persistence: HistorySettings["persistence"]): void;
	getNotificationSettings(): NotificationSettings;
	setNotificationsEnabled(enabled: boolean): void;

	setFullscreenExitOutput(output: FullscreenExitOutput): void;

	getFullscreenScrollbar(): ScrollViewScrollbar;

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void;

	getFullscreenCopyOnSelect(): boolean;

	setFullscreenCopyOnSelect(enabled: boolean): void;

	getFullscreenWheelScrollLines(): WheelScrollLines;

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void;

	getImageAutoResize(): boolean;

	setImageAutoResize(enabled: boolean): void;

	getBlockImages(): boolean;

	setBlockImages(blocked: boolean): void;

	getEnabledModels(): string[] | undefined;

	/**
	 * The resolved `defaultTools` selection, or undefined when no settings layer sets it. A list of only
	 * `+name`/`-name` entries modifies `defaults`: the session's own default tools, or pi's four when omitted.
	 */
	getDefaultTools(defaults?: readonly string[]): string[] | undefined;

	setEnabledModels(patterns: string[] | undefined): void;

	getDoubleEscapeAction(): "fork" | "tree" | "none";

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void;

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all";

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void;

	getShowHardwareCursor(): boolean;

	setShowHardwareCursor(enabled: boolean): void;

	getEditorPaddingX(): number;

	setEditorPaddingX(padding: number): void;

	getOutputPad(): 0 | 1;

	setOutputPad(padding: 0 | 1): void;

	getAutocompleteMaxVisible(): number;

	setAutocompleteMaxVisible(maxVisible: number): void;

	getCodeBlockIndent(): string;

	getMermaidRenderingMode(): MermaidRenderingMode;

	setMermaidRenderingMode(mode: MermaidRenderingMode): void;

	getWarnings(): WarningSettings;

	setWarnings(warnings: WarningSettings): void;

	getAnthropicExtraUsageWarning(): boolean;

	setAnthropicExtraUsageWarning(enabled: boolean): void;

	getAutoSessionName(): boolean;

	setAutoSessionName(enabled: boolean): void;

	getShellFileChanges(): boolean;

	setShellFileChanges(enabled: boolean): void;

	getClaudeHooks(): ClaudeHookSettings;

	/** Turns the hooks of the user's and the project's Claude Code settings on or off. */
	setClaudeHooks(enabled: boolean): void;

	getShellEdits(): boolean;

	setShellEdits(enabled: boolean): void;
}

/**
 * Synchronous factory shape. The concrete file-backed SettingsManager.create
 * asynchronously loads the settings layers and must be awaited.
 */
export interface SettingsManagerStatic {
	/** Create a manager using settings already available to a synchronous factory. */
	create(cwd: string, agentDir?: string, options?: SettingsManagerCreateOptions): SettingsManager;

	/** Create a SettingsManager from an arbitrary storage backend */
	fromStorage(storage: SettingsStorage, options?: SettingsManagerCreateOptions): SettingsManager;

	/** Create an in-memory SettingsManager (no file I/O) */
	inMemory(settings?: Partial<Settings>, options?: SettingsManagerCreateOptions): SettingsManager;
}
