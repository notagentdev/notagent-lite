import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	type Component,
	Container,
	getCapabilities,
	isFocusable,
	matchesKey,
	ProcessTerminal,
	type RgbColor,
	ScrollView,
	type TerminalColors,
	TruncatedText,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
} from "@notagent-lite/tui";
import { getAgentDir, SettingsManager, type SettingsManagerContract, VERSION } from "../../config/index.ts";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import { type EditorFactory, extensionSource } from "../../extensions/index.ts";
import { GOAL_STATUS_KEY } from "../../goal/index.ts";
import { bindShutdownSignals, openBrowser } from "../../process/index.ts";
import {
	type AnimationDemand,
	AnimationScheduler,
	AppKeybindingsManager,
	adaptTheme,
	CombinedProvider,
	CustomEditor,
	createKeybindingHints,
	FileReferenceProvider,
	Footer,
	type FooterState,
	getActiveTheme,
	getEditorTheme,
	keyboundTerminal,
	mergeDemand,
	NO_ANIMATION,
	PendingMessages,
	SlashCommandProvider,
	StartupHeader,
	StatusRegion,
	sanitizeLine,
	setActiveTheme,
	type Theme,
	Transcript,
	withHostKeybindings,
} from "../../ui/index.ts";
import { findFiles } from "./attachments.ts";
import { createCommands } from "./commands.ts";
import { Dialogs, type DisposableComponent } from "./dialogs.ts";
import { ChatDocument } from "./document.ts";
import { createExtensionUI } from "./extension-ui.ts";
import { watchGitBranch } from "./git-branch.ts";
import type { InteractiveModeOptions } from "./index.ts";
import { createInput } from "./input.ts";
import { errorText, Notices } from "./notices.ts";
import { completionMessage, detectWindowsVsCode, notificationSequence, scrollbackRowBudget } from "./notifications.ts";
import { copyText, editExternally } from "./platform.ts";
import { ShellPreview } from "./shell-preview.ts";
import { TerminalSession } from "./terminal-session.ts";
import { Themes } from "./themes.ts";
import { TranscriptFeed } from "./transcript-feed.ts";
import { WindowTitle } from "./window-title.ts";
import { WorkingStatus } from "./working-status.ts";

const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in /settings.";

export class InteractiveApp {
	readonly tui: TuiAltScreen | TuiMainScreen;
	readonly transcript: Transcript;
	private readonly runtime: SessionRuntime;
	private readonly options: InteractiveModeOptions;
	private readonly keys: AppKeybindingsManager;
	private readonly scheduler: AnimationScheduler;
	private readonly dialogs: Dialogs;
	private readonly header = new Container();
	private readonly above = new Container();
	private readonly below = new Container();
	private readonly footerSlot = new Container();
	private readonly startupRows: Transcript;
	private readonly startupNotices: Notices;
	private readonly shells: ShellPreview;
	private readonly statuses = new Container();
	/** The goal's extension status, shown in the footer's goal row. */
	private goalStatus?: string;
	private readonly startup: StartupHeader;
	private readonly pending: PendingMessages;
	private readonly status: StatusRegion;
	private readonly working: WorkingStatus;
	private readonly footer: Footer;
	private readonly feed: TranscriptFeed;
	private document?: ChatDocument;
	private readonly notices: Notices;
	private readonly commands: ReturnType<typeof createCommands>;
	private readonly extension: ReturnType<typeof createExtensionUI>;
	private readonly input: ReturnType<typeof createInput>;
	private readonly quit = Promise.withResolvers<number>();
	private readonly lifetime = new AbortController();
	private readonly footerListeners = new Set<() => void>();
	private readonly themes: Themes;
	private readonly terminalSession: TerminalSession;
	private editor: ReturnType<EditorFactory>;
	private generation: SessionRuntime["extensionRunner"];
	private session: SessionRuntime["sessionManager"];
	private readonly launchCwd: string;
	private trackedLeaf: string | null;
	private windowsVsCode = false;
	private theme: Theme;
	private git?: AbortController;
	private readonly gitProbes = new Set<Promise<unknown>>();
	private branch?: string;
	private customHeader?: DisposableComponent;
	private customFooter?: DisposableComponent;
	private runStartedAt?: number;
	private compactionId?: string;
	private expanded = false;
	private ran = false;
	private demand = NO_ANIMATION;
	private keyConfig: unknown;
	private shortcuts: ReturnType<SessionRuntime["extensionRunner"]["getShortcuts"]> = new Map();
	private programStatus = "";
	private focused = true;
	/** The terminal's background (OSC 11), which the working indicator's shimmer fades toward; undefined until it answers. */
	private terminalBackground: RgbColor | undefined;
	private readonly cleanupErrors: unknown[] = [];
	private settingsWatcher?: { settings: SettingsManagerContract; unsubscribe?: () => void };
	private readonly displayedSaveErrors = new WeakSet<Error>();
	private readonly settingsWrites = new Set<Promise<void>>();
	private readonly failures: unknown[] = [];
	private providerCount = 0;
	private themeLoad = 0;
	private themeChoice = 0;
	private acceptingInput = false;
	private startupDiagnostics = true;
	private anthropicWarningShown = false;
	private anthropicWarningCheck?: { model: SessionRuntime["model"]; enabled: boolean };
	private readonly windowTitle: WindowTitle;
	private runResponse = "";

	constructor(runtime: SessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtime = runtime;
		this.options = options;
		this.session = runtime.sessionManager;
		this.launchCwd = this.session.getCwd();
		this.trackedLeaf = this.session.getLeafId();
		this.generation = runtime.extensionRunner;
		const settings = runtime.settingsManager;
		this.keys = new AppKeybindingsManager({
			platform: {
				os: options.platform ?? process.platform,
				wsl: Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP),
			},
			readUserConfig: () => (options.readKeybindings ? options.readKeybindings() : this.keyConfig),
		});
		const terminal = keyboundTerminal(options.terminal ?? new ProcessTerminal(), this.keys);
		const mode = options.tuiMode ?? settings.getTuiMode();
		const clipboard = options.copyText ?? copyText;
		this.tui =
			mode === "fullscreen"
				? new TuiAltScreen(terminal, settings.getShowHardwareCursor(), undefined, {
						copyOnSelect: settings.getFullscreenCopyOnSelect(),
						wheelScrollLines: settings.getFullscreenWheelScrollLines(),
						copySelection: async (text) => {
							await clipboard(text);
							return true;
						},
					})
				: new TuiMainScreen(
						terminal,
						settings.getShowHardwareCursor(),
						undefined,
						() => this.document?.prepareReplay(),
						{
							changes: () => this.document?.scrollbackChanges() ?? [],
							isSettled: (id) => this.transcript.isSettled(id),
						},
					);
		this.tui.setClearOnShrink(settings.getClearOnShrink());
		this.windowTitle = new WindowTitle(
			(title) => this.tui.setWindowTitle(title),
			() => ({ name: this.sessionName, cwd: this.session.getCwd() }),
		);

		this.themes = new Themes(settings, options.themes);
		this.theme = this.themes.selected(settings) ?? this.themes.fallback();
		this.scheduler = new AnimationScheduler<ReturnType<typeof setTimeout>>(
			{ now: Date.now, setTimeout, clearTimeout },
			() => {
				const deadline = this.demand.deadline;
				const spinnerDue = deadline !== undefined && deadline <= this.scheduler.current().now;
				this.dialogs.checkExpiry();
				this.changed();
				if (spinnerDue && this.terminalSession.started) this.tui.renderNow();
			},
		);
		this.terminalSession = new TerminalSession({
			tui: this.tui,
			signal: this.lifetime.signal,
			onStart: () => {
				this.programStatus = "";
				this.scheduler.setBlinkAllowed(this.focused && !this.dialogs.active);
				this.windowTitle.start();
				this.scheduler.start();
				this.queryTerminalBackground();
				this.changed();
			},
			onStop: () => {
				this.focused = true;
				this.windowTitle.stop();
				this.scheduler.stop();
			},
		});
		const host = this;
		const hints = createKeybindingHints(
			{ fg: (color, line) => host.theme.fg(color, line) },
			this.keys,
			process.platform === "darwin",
		);
		const transcriptOptions: ConstructorParameters<typeof Transcript>[0] = {
			theme: this.theme,
			markPrompts: mode === "fullscreen",
			clock: this.scheduler,
			hints,
			keys: {
				get expand() {
					return hints.keyText("app.tools.expand");
				},
				get interrupt() {
					return hints.keyText("app.interrupt");
				},
				get selectCancel() {
					return hints.keyText("tui.select.cancel");
				},
			},
			env: {
				get cwd() {
					return host.session.getCwd();
				},
				get outputPad() {
					return host.runtime.settingsManager.getOutputPad();
				},
				homeDir: homedir(),
				hyperlinks: getCapabilities().hyperlinks,
				get showLinkUrls() {
					return host.runtime.settingsManager.getShowLinkUrls();
				},
				get showImages() {
					return host.runtime.settingsManager.getShowImages();
				},
				get imageWidthCells() {
					return host.runtime.settingsManager.getImageWidthCells();
				},
				get terminalBackground() {
					return host.terminalBackground;
				},
			},
			onInvalidate: () => this.tui.requestRender(),
		};
		this.transcript = new Transcript({ ...transcriptOptions, trackScrollback: mode === "regular" });
		this.startupRows = new Transcript(transcriptOptions);
		this.startupNotices = new Notices(this.startupRows);
		this.feed = new TranscriptFeed(this.transcript, runtime, () => this.changed());
		this.notices = new Notices(this.transcript);
		this.shells = new ShellPreview(
			runtime,
			() => ({
				theme: this.theme,
				clock: this.scheduler,
				hints,
				env: {
					cwd: this.session.getCwd(),
					outputPad: this.runtime.settingsManager.getOutputPad(),
					hyperlinks: getCapabilities().hyperlinks,
					showImages: false,
					imageWidthCells: 0,
				},
			}),
			() => this.changed(),
			(message) => this.notices.show(message, "warning"),
		);
		this.startup = new StartupHeader(this.theme, this.startupInfo());
		this.pending = new PendingMessages(this.theme);
		this.status = new StatusRegion(this.theme, this.scheduler, {
			get interruptKey() {
				return host.keys.keyText("app.interrupt");
			},
			get terminalBackground() {
				return host.terminalBackground;
			},
		});
		this.working = new WorkingStatus(this.status, this.scheduler);
		this.footer = new Footer(this.theme, this.footerState());
		this.dialogs = new Dialogs(
			this.tui,
			() => this.changed(),
			(blocked) => {
				if (this.runtime.isStreaming) {
					const label = blocked?.kind === "permission" ? "Approval requested" : "Question";
					this.notifyTerminal(blocked?.message ? `${label}: ${blocked.message}` : `${label} awaiting an answer`);
				}
			},
		);
		const context = () => ({ theme: this.theme, keybindings: this.keys });
		const signal = this.lifetime.signal;
		const newEditor = (factory: EditorFactory | undefined) =>
			factory
				? factory(this.tui, getEditorTheme(this.theme), this.keys)
				: new CustomEditor(this.tui, getEditorTheme(this.theme), this.keys, {
						paddingX: this.runtime.settingsManager.getEditorPaddingX() + 2,
						autocompleteMaxVisible: this.runtime.settingsManager.getAutocompleteMaxVisible(),
					});
		this.editor = newEditor(undefined);
		this.extension = createExtensionUI({
			current: () => this.syncGeneration(),
			tui: this.tui,
			dialogs: this.dialogs,
			keys: this.keys,
			clock: { current: () => ({ ...this.scheduler.current(), now: Date.now() }) },
			theme: () => this.theme,
			themes: () => this.themes.list().flatMap(({ name, sourcePath }) => (name ? [{ name, path: sourcePath }] : [])),
			getTheme: (name) => this.themes.get(name),
			setTheme: (input) => {
				try {
					const theme = typeof input === "string" ? this.themes.get(input) : adaptTheme(input);
					if (!theme) return { success: false, error: `Unknown theme ${input}` };
					if (typeof input === "string") this.runtime.settingsManager.setTheme(input);
					this.themeChoice++;
					this.applyTheme(theme);
					return { success: true };
				} catch (error) {
					return { success: false, error: errorText(error) };
				}
			},
			editor: () => this.editor,
			makeEditor: (factory) => {
				const previous = this.editor;
				const next = newEditor(factory);
				next.setText(previous.getExpandedText?.() ?? previous.getText());
				this.bindEditor(next);
				this.editor = next;
				this.dialogs.setEditor(this.editorControls(next));
				previous.onChange = undefined;
				previous.onSubmit = undefined;
				if (previous instanceof CustomEditor) {
					previous.actionHandlers.clear();
					previous.onExtensionShortcut = undefined;
					previous.onPasteImage = undefined;
				}
				if ("dispose" in previous && typeof previous.dispose === "function") previous.dispose();
			},
			autocomplete: () =>
				new CombinedProvider([
					new SlashCommandProvider(this.commands.list()),
					new FileReferenceProvider(async (query, signal) => {
						try {
							return await findFiles(this.session.getCwd(), query, signal);
						} catch (error) {
							if (!signal.aborted) this.notices.error(error);
							return [];
						}
					}),
				]),
			working: (message, visible, indicator) => {
				this.working.configure(message, visible, indicator);
				this.changed();
			},
			hiddenThinkingLabel: (label) => {
				this.transcript.setHiddenThinkingLabel(label);
				this.changed();
			},
			getToolsExpanded: () => this.expanded,
			setToolsExpanded: (expanded) => {
				this.expanded = expanded;
				this.transcript.setExpanded(expanded);
				this.shells.setExpanded(expanded);
				this.tui.requestRender(true);
			},
			notify: (message, type) => {
				this.syncGeneration();
				const notices = this.acceptingInput ? this.notices : this.startupNotices;
				notices.show(message, type === "error" || type === "warning" ? type : "status");
				this.changed();
			},
			setTitle: (title) => {
				if (this.lifetime.signal.aborted) return;
				this.windowTitle.setExtensionTitle(title);
			},
			replaceHeader: (component) => {
				const previous = this.customHeader;
				this.customHeader = component;
				this.mountHeader();
				if (previous !== component) previous?.dispose?.();
				this.changed();
			},
			replaceFooter: (component) => {
				const previous = this.customFooter;
				this.customFooter = component;
				this.footerSlot.clear();
				if (component) this.footerSlot.addChild(component);
				else {
					this.footerSlot.addChild(this.footer);
					this.footerSlot.addChild(this.statuses);
				}
				if (previous !== component) previous?.dispose?.();
				this.changed();
			},
			widgets: (above, below) => {
				this.above.clear();
				this.below.clear();
				for (const item of above) this.above.addChild(item);
				for (const item of below) this.below.addChild(item);
				this.changed();
			},
			footerData: {
				getGitBranch: () => this.branch ?? null,
				getAvailableProviderCount: () => this.availableProviderCount(),
				getExtensionStatuses: () => new Map(this.extension.statuses),
				onBranchChange: (callback) => {
					this.footerListeners.add(callback);
					return () => {
						this.footerListeners.delete(callback);
					};
				},
			},
			openExternalEditor: (text) => this.openExternalEditor(text),
			changed: () => this.refreshStatuses(),
		});
		this.commands = createCommands({
			runtime,
			context,
			ui: this.extension.ui,
			notices: this.notices,
			projectTrust: options.projectTrust,
			signal,
			choose: (factory, signal) => this.dialogs.open(factory, () => undefined, { signal }),
			sync: () => this.sync(),
			replay: () => this.replay(),
			refreshSession: async () => {
				this.sync();
				await this.loadThemes();
			},
			reload: async () => {
				await this.readKeybindings();
				await runtime.reload();
				this.sync();
				await this.loadThemes();
				this.notices.show("Configuration and resources reloaded.");
			},
			quit: () => this.finish(0),
			copy: async () => {
				if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection() && !this.tui.getCopyOnSelect()) {
					await this.tui.copyActiveSelectionToClipboard();
					return;
				}
				if (!this.feed.lastAnswer) return this.notices.show("No assistant answer to copy.");
				await clipboard(this.feed.lastAnswer);
				this.notices.show("Copied the last assistant answer.");
			},
			hooks: () => {
				for (const diagnostic of this.hookDiagnostics()) this.notices.recordHookDeclaration(diagnostic);
				return this.runtime.hooksDisabled ? [] : options.hooks?.();
			},
			credentialsChanged: () => {
				this.refreshProviders();
				void this.maybeWarnAboutAnthropicSubscriptionAuth(true);
			},
			changed: () => this.changed(),
			openBrowser: options.openBrowser ?? ((url) => openBrowser(url, { platform: options.platform })),
			copyText: clipboard,
			previewTheme: (name) => {
				const theme = this.themes.get(name);
				if (theme) this.applyTheme(theme);
			},
			toggleThinking: (hide) => this.setThinkingHidden(hide),
			reloadHistory: () => void this.input.history.load(),
			redrawMarkdown: () => {
				this.transcript.invalidate();
				this.startupRows.invalidate();
				this.tui.requestRender();
			},
			restoreAttachments: (text, images) => this.input.restoreAttachments(text, images),
		});
		this.input = createInput({
			runtime,
			agentDir: this.agentDir,
			reportHistoryError: (error) => reportFailure(error, this.options),
			keys: this.keys,
			signal,
			editor: () => this.editor,
			notices: this.notices,
			command: this.commands.dispatch,
			nameSession: (text) => this.nameSession(text),
			shell: (text) => this.shells.execute(text),
			edit: (text) => this.openExternalEditor(text),
			quit: () => this.finish(0),
			suspend: () => this.suspend(),
			changed: () => this.sync(),
			pasteImage: options.pasteImage,
			toggleExpanded: () => {
				this.extension.ui.setToolsExpanded(!this.expanded);
				this.notices.show(`Tool output: ${this.expanded ? "expanded" : "collapsed"}`);
				this.changed();
			},
			toggleThinking: () => this.setThinkingHidden(!runtime.settingsManager.getHideThinkingBlock()),
		});
		this.refreshShortcuts();
		this.bindEditor(this.editor);
		this.dialogs.setEditor(this.editorControls(this.editor));
		this.extension.ui.setFooter(undefined);
		this.mountHeader();
		this.mountLayout();
		this.tui.setSuspendSignalHandler(this.input.suspend);
		this.tui.onTerminalColorSchemeChange((appearance) => {
			this.terminalBackground = undefined;
			this.queryTerminalBackground();
			this.themes.setAppearance(appearance);
			const theme = this.themes.selected(this.runtime.settingsManager);
			if (theme && !this.dialogs.active) this.applyTheme(theme);
		});
		this.tui.setTerminalColorSchemeNotifications(true);
		this.tui.setTerminalFocusReporting(true);
		this.tui.onTerminalFocusChange((focused) => {
			if (!this.terminalSession.started) return;
			this.focused = focused;
			this.scheduler.setBlinkAllowed(focused && !this.dialogs.active);
		});
		this.tui.addInputListener(() => {
			this.runtime.noteInput();
			return !this.acceptingInput && !this.dialogs.active ? { consume: true } : undefined;
		});
	}

	/** Asks the terminal for its background. A terminal that never answers leaves the fallback fade (black or white). */
	private queryTerminalBackground(): void {
		const apply = ({ background }: TerminalColors) => {
			if (!background || this.lifetime.signal.aborted) return;
			this.terminalBackground = background;
			this.changed();
		};
		void this.tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: apply }).then(apply);
	}

	get presentationStats() {
		return { ...this.feed.stats };
	}

	get transcriptRowsCopied(): number {
		return this.document?.rowsCopied ?? 0;
	}

	get isAcceptingInput(): boolean {
		return this.acceptingInput && !this.lifetime.signal.aborted;
	}

	private mountLayout(): void {
		let scroll: ScrollView | undefined;
		const fullscreen = this.tui instanceof TuiAltScreen;
		const document = new ChatDocument(
			this.header,
			this.transcript,
			() => this.feed.flush(),
			() => (this.tui instanceof TuiMainScreen ? this.tui.viewportTop : (scroll?.scrollTop ?? 0)),
			fullscreen
				? undefined
				: () =>
						scrollbackRowBudget(
							this.runtime.settingsManager.getTerminalResizeReflowMaxRows(),
							this.options.env ?? process.env,
							this.windowsVsCode,
						),
		);
		this.document = document;
		const dock = [
			this.pending,
			this.shells.slot,
			this.working,
			this.above,
			this.dialogs.slot,
			this.below,
			this.footerSlot,
		];
		if (this.tui instanceof TuiAltScreen) {
			scroll = new ScrollView(document, {
				follow: "end",
				primary: true,
				scrollbar: this.runtime.settingsManager.getFullscreenScrollbar(),
				scrollbarThumbStyle: (line) => this.theme.style(line, { bg: this.theme.colors.scrollbarThumb }),
			});
			this.tui.setLayoutRoot(new VStack([{ component: scroll, grow: 1, basis: 0 }, ...dock]));
		} else {
			this.tui.addChild(document);
			this.tui.addChild(new VStack(dock));
		}
	}

	private startupInfo() {
		const model = this.runtime.model;
		return {
			appName: "notagent-lite",
			version: VERSION,
			cwd: this.session.getCwd(),
			gitBranch: this.branch,
			model: model ? `${model.provider}/${model.id}` : undefined,
		};
	}

	private mountHeader(): void {
		this.header.clear();
		if (this.customHeader) this.header.addChild(this.customHeader);
		else if (!this.runtime.settingsManager.getQuietStartup()) this.header.addChild(this.startup);
		this.header.addChild(this.startupRows);
	}

	private footerState(): FooterState {
		const { model, modelRuntime } = this.runtime;
		const contextWindow = model?.contextWindow ?? 0;
		const tokens = this.feed.contextTokens;
		return {
			usage: this.feed.usage,
			latestPrompt: this.feed.latestPrompt,
			subscription: model ? modelRuntime.isUsingSubscription(model.provider) : false,
			creditPool: this.runtime.creditPool,
			contextPercent: contextWindow > 0 && tokens !== undefined ? (100 * tokens) / contextWindow : undefined,
			contextWindow,
			model,
			thinkingLevel: this.runtime.thinkingLevel,
			providerCount: this.providerCount,
			backgroundShells: this.runtime.backgroundShells,
			experimentalFeatureCount: this.runtime.experimentalFeatureCount,
			workspace: this.options.workspaceInFooter
				? { cwd: this.session.getCwd(), homeDir: homedir(), branch: this.branch }
				: undefined,
			sessionName: this.sessionName,
			goal: this.goalStatus,
		};
	}

	/** The goal's status belongs to the footer's goal row; every other extension status gets a row of its own. */
	private refreshStatuses(): void {
		this.statuses.clear();
		this.goalStatus = this.extension.statuses.get(GOAL_STATUS_KEY);
		for (const [key, value] of this.extension.statuses) {
			if (key === GOAL_STATUS_KEY) continue;
			this.statuses.addChild(new TruncatedText(this.theme.fg("dim", sanitizeLine(value)), 2, 0));
		}
		this.footer.setState(this.footerState());
		this.changed();
	}

	private changed(): void {
		const demand = mergeDemand(
			this.transcript.animationDemand(),
			this.working.animationDemand(),
			this.shells.animationDemand(),
			...this.dialogs.animationDemands(),
		);
		if (!sameDemand(demand, this.demand)) {
			this.demand = demand;
			this.scheduler.setDemand(demand);
		}
		if (this.dialogs.active === this.focusedBlink) {
			this.focusedBlink = !this.dialogs.active;
			this.scheduler.setBlinkAllowed(this.focused && this.focusedBlink);
		}
		this.tui.requestRender();
		if (this.terminalSession.started) this.updateProgramStatus();
	}

	private focusedBlink = true;

	private updateProgramStatus(): void {
		const blocked = this.dialogs.blocked;
		const state = blocked
			? "blocked"
			: this.runStartedAt !== undefined || this.runtime.isCompacting
				? "working"
				: "idle";
		const key = JSON.stringify([state, blocked]);
		if (key === this.programStatus) return;
		this.programStatus = key;
		this.tui.terminal.setProgramStatus({ state, app: "notagent-lite", ...blocked });
	}

	private sync(): void {
		if (this.lifetime.signal.aborted) return;
		this.syncGeneration();
		if (this.acceptingInput) {
			this.syncLeaf();
			void this.maybeWarnAboutAnthropicSubscriptionAuth();
		}
		this.refreshFooter();
		this.refreshPending();
		this.tui.setShowHardwareCursor(this.runtime.settingsManager.getShowHardwareCursor());
		this.changed();
	}

	private get sessionName(): string | undefined {
		return this.runtime.sessionName ?? this.runtime.sessionTitlePreview;
	}

	private refreshFooter(): void {
		this.footer.setState(this.footerState());
		this.windowTitle.refresh();
	}

	private notifyTerminal(message: string, preview = false): void {
		if (!this.terminalSession.started || this.lifetime.signal.aborted) return;
		const { enabled, condition, method } = this.runtime.settingsManager.getNotificationSettings();
		if (!enabled || (condition === "unfocused" && this.focused)) return;
		this.tui.terminal.write(
			notificationSequence(method, preview ? completionMessage(message) : message, this.options.env ?? process.env),
		);
	}
	private refreshPending(): void {
		const { steering, followUp } = this.runtime.getQueueSnapshot();
		this.pending.setState({
			steering: steering.map(({ text }) => text),
			followUp: followUp.map(({ text }) => text),
			dequeueKey: this.keys.keyDisplayText("app.message.dequeue"),
		});
	}

	private watchSettings(): void {
		const settings = this.runtime.settingsManager;
		const previous = this.settingsWatcher;
		if (settings === previous?.settings) return;
		if (previous) {
			const writes = this.flushSettings(previous);
			this.settingsWrites.add(writes);
			void writes.then(() => this.settingsWrites.delete(writes));
		}
		const unsubscribe =
			settings instanceof SettingsManager
				? settings.onSaveError((error) => {
						if (!this.terminalSession.started) return;
						try {
							this.notices.show(error.message, "warning");
							this.tui.requestRender();
							this.displayedSaveErrors.add(error);
						} catch (failure) {
							this.cleanupErrors.push(failure);
						}
					})
				: undefined;
		this.settingsWatcher = { settings, unsubscribe };
	}

	private async flushSettings({ settings, unsubscribe }: NonNullable<InteractiveApp["settingsWatcher"]>) {
		try {
			await settings.flush();
		} catch (error) {
			if (error instanceof AggregateError) {
				const failures = error.errors.filter((cause: unknown) => !this.wasSaveErrorDisplayed(cause));
				if (failures.length) this.cleanupErrors.push(new AggregateError(failures, error.message));
			} else if (!this.wasSaveErrorDisplayed(error)) {
				this.cleanupErrors.push(error);
			}
		} finally {
			unsubscribe?.();
		}
	}

	private wasSaveErrorDisplayed(error: unknown): boolean {
		return error instanceof Error && this.displayedSaveErrors.has(error);
	}

	private syncGeneration(): void {
		const generation = this.runtime.extensionRunner;
		if (generation === this.generation) return;
		try {
			// The previous runner still owns its UI while its SessionShutdown handler runs.
			this.generation.getUIContext();
			return;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
		}
		const previousSession = this.session;
		this.generation = generation;
		this.session = this.runtime.sessionManager;
		this.anthropicWarningCheck = undefined;
		const preserveDraft = previousSession === this.session;
		this.themeLoad++;
		this.dialogs.reset();
		this.footerListeners.clear();
		this.extension.reset();
		this.input.reset(preserveDraft);
		this.windowTitle.setExtensionTitle(undefined);
		if (!preserveDraft) this.input.history.loadSessionPrompts();
		void this.input.history.load();
		this.notices.reset();
		this.startupRows.clear();
		this.startupNotices.reset();
		this.showStartupWarnings();
		this.watchSettings();
		this.startupDiagnostics = false;
		this.refreshPending();
		if (previousSession.getCwd() !== this.session.getCwd()) this.themes.clearFiles();
		const theme = this.themes.selected(this.runtime.settingsManager) ?? this.themes.fallback();
		this.applyTheme(theme);
		this.mountHeader();
		this.shells.clear();
		this.extension.autocomplete();
		this.refreshShortcuts();
		this.bindEditor(this.editor);
		this.refreshProviders();
		this.watchBranch();
		this.runStartedAt = undefined;
		this.windowTitle.setWorking(false, this.terminalSession.started);
		this.runResponse = "";
		this.status.setState(undefined);
		this.compactionId = undefined;
		this.replay();
		this.refreshGenerationThemes(generation);
	}

	private refreshGenerationThemes(generation: SessionRuntime["extensionRunner"]): void {
		void this.runtime
			.waitForIdle()
			.then(async () => {
				if (
					this.generation === generation &&
					!this.lifetime.signal.aborted &&
					this.runtime.extensionResourcePaths.themePaths?.length
				)
					await this.loadThemes(false);
			})
			.catch((error: unknown) => {
				if (this.generation !== generation || this.lifetime.signal.aborted) return;
				this.notices.error(error);
				this.changed();
			});
	}

	private syncLeaf(): void {
		const leaf = this.session.getLeafId();
		if (this.trackedLeaf === leaf) return;
		let cursor = leaf;
		// Model, thinking and labels can append metadata without a conversation event.
		while (cursor !== null && cursor !== this.trackedLeaf) {
			const entry = this.session.getEntry(cursor);
			if (
				!entry ||
				entry.type === "message" ||
				entry.type === "compaction" ||
				entry.type === "branch_summary" ||
				entry.type === "custom_message" ||
				entry.type === "usage"
			)
				break;
			cursor = entry.parentId;
		}
		if (cursor !== this.trackedLeaf) this.replay();
		else this.trackedLeaf = leaf;
	}

	private replay(force = true): void {
		this.feed.replay();
		this.trackedLeaf = this.session.getLeafId();
		this.transcript.setHideThinking(this.runtime.settingsManager.getHideThinkingBlock());
		if (this.tui instanceof TuiAltScreen) {
			this.tui.resetTextSelection();
			this.tui.scrollToBottom();
			this.tui.requestRender(force);
		} else if (force) {
			this.tui.requestRender(true);
		} else {
			this.tui.requestInitialHistoryReplay();
		}
		this.refreshFooter();
		this.changed();
	}

	private setThinkingHidden(hidden: boolean): void {
		this.runtime.settingsManager.setHideThinkingBlock(hidden);
		this.transcript.setHideThinking(hidden);
		this.notices.show(`Thinking blocks: ${hidden ? "hidden" : "visible"}`);
		this.tui.requestRender(true);
	}

	private applyTheme(theme: Theme): void {
		if (theme === this.theme) return;
		this.theme = theme;
		setActiveTheme(theme);
		this.transcript.setTheme(theme);
		this.startupRows.setTheme(theme);
		this.shells.setTheme(theme);
		this.startup.setTheme(theme);
		this.footer.setTheme(theme);
		this.pending.setTheme(theme);
		this.status.setTheme(theme);
		this.extension.ui.setEditorComponent(this.extension.ui.getEditorComponent());
		this.refreshStatuses();
		if (this.tui instanceof TuiMainScreen && this.acceptingInput) this.tui.requestRender(true);
	}

	private watchBranch(): void {
		this.git?.abort();
		this.git = new AbortController();
		this.branch = undefined;
		this.startup.setInfo(this.startupInfo());
		const { signal } = this.git;
		const report = (error: unknown) => {
			if (signal.aborted || this.lifetime.signal.aborted) return;
			if (this.acceptingInput) this.notices.error(error);
			else this.startupNotices.show(errorText(error), "warning");
			this.changed();
		};
		const probe = watchGitBranch(
			this.session.getCwd(),
			signal,
			(branch) => {
				if (this.branch === branch) return;
				this.branch = branch;
				this.startup.setInfo(this.startupInfo());
				for (const callback of this.footerListeners) {
					try {
						callback();
					} catch (error) {
						report(error);
					}
				}
				this.sync();
			},
			report,
		).catch(report);
		if (process.platform === "win32") {
			this.gitProbes.add(probe);
			void probe.then(() => this.gitProbes.delete(probe));
		}
	}

	private runtimeEvent(event: RuntimeEvent): void {
		if (this.lifetime.signal.aborted) return;
		const oldGeneration = this.generation;
		this.syncGeneration();
		if (oldGeneration === this.generation) this.feed.event(event);
		if (this.acceptingInput) this.notices.event(event);
		else this.showStartupEvent(event);
		this.shells.event(event);
		const now = Date.now();
		switch (event.type) {
			case "agent_start":
				this.runStartedAt ??= now;
				this.runResponse = "";
				this.windowTitle.setWorking(true, this.terminalSession.started);
				this.working.started(this.runStartedAt);
				break;
			case "agent_end": {
				const response = event.messages.findLast((message) => message.role === "assistant");
				if (response?.role === "assistant") {
					this.runResponse = response.content
						.flatMap((block) => (block.type === "text" ? [block.text] : []))
						.join("\n");
				}
				break;
			}
			case "agent_settled":
				if (this.runStartedAt !== undefined && !event.aborted) {
					this.notifyTerminal(this.runResponse, true);
				}
				this.runResponse = "";
				this.windowTitle.setWorking(false, this.terminalSession.started);
				this.status.setState(
					this.runStartedAt === undefined ? undefined : { kind: "settled", durationMs: now - this.runStartedAt },
				);
				this.runStartedAt = undefined;
				break;
			case "auto_retry_start":
			case "summarization_retry_scheduled":
				this.status.setState({
					kind: "retry",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					retryAt: now + event.delayMs,
				});
				break;
			case "auto_retry_end":
			case "summarization_retry_finished":
				this.restoreWorking();
				break;
			case "summarization_retry_attempt_start":
				if (event.source === "branchSummary") this.status.setState({ kind: "branchSummary", startedAt: now });
				else this.restoreWorking();
				break;
			case "compaction_start":
				this.compactionId = this.feed.id("compaction");
				this.feed.upsert({
					kind: "compactionProgress",
					id: this.compactionId,
					revision: 0,
					reason: event.reason,
					startedAt: now,
				});
				break;
			case "compaction_end": {
				if (this.compactionId) this.transcript.remove(this.compactionId);
				this.compactionId = undefined;
				const entry = this.session.getLeafEntry();
				if (event.result && entry?.type === "compaction") this.feed.entry(entry);
				break;
			}
			case "queue_update":
			case "queue_changed":
				this.refreshPending();
				break;
			case "hook_status":
				if (event.message === undefined) this.restoreWorking();
				else this.status.setState({ kind: "working", startedAt: this.runStartedAt ?? now, message: event.message });
				break;
			case "terminal_sequence":
				if (this.terminalSession.started) this.tui.terminal.write(event.sequence);
				break;
		}
		if (event.type === "message_end" || event.type === "entry_appended" || event.type === "compaction_end")
			this.trackedLeaf = this.session.getLeafId();
		if (
			this.acceptingInput &&
			(oldGeneration !== this.generation ||
				event.type === "thinking_level_changed" ||
				event.type === "agent_start" ||
				event.type === "agent_settled")
		) {
			void this.maybeWarnAboutAnthropicSubscriptionAuth();
		}
		if (event.type !== "message_update" && event.type !== "tool_execution_update") this.refreshFooter();
		this.changed();
	}

	private restoreWorking(): void {
		if (this.runStartedAt === undefined) this.status.setState(undefined);
		else this.working.started(this.runStartedAt);
	}

	private bindEditor(editor: ReturnType<EditorFactory>): void {
		this.input.bind(editor);
		if (editor instanceof CustomEditor) editor.onExtensionShortcut = (data) => this.extensionShortcut(data);
	}

	private editorControls(editor: ReturnType<EditorFactory>): Component {
		if (editor instanceof CustomEditor) return editor;
		const focusable = isFocusable(editor) ? editor : undefined;
		return Object.assign(
			{
				get focused() {
					return focusable?.focused ?? false;
				},
				set focused(value: boolean) {
					if (focusable) focusable.focused = value;
				},
				get wantsKeyRelease() {
					return editor.wantsKeyRelease;
				},
				get capturesViewportInput() {
					return editor.capturesViewportInput;
				},
				render: (width: number) => editor.render(width),
				invalidate: () => editor.invalidate(),
				handleInput: (data: string) => {
					if (this.extensionShortcut(data)) return;
					if (
						this.keys.matches(data, "app.interrupt") &&
						"isShowingAutocomplete" in editor &&
						typeof editor.isShowingAutocomplete === "function" &&
						editor.isShowingAutocomplete()
					) {
						editor.handleInput(data);
						return;
					}
					if (!this.input.control(data)) editor.handleInput(data);
				},
			},
			editor.handleMouse ? { handleMouse: editor.handleMouse.bind(editor) } : {},
		);
	}

	private extensionShortcut(data: string): boolean {
		const runner = this.runtime.extensionRunner;
		const shortcut = [...this.shortcuts.values()].find(({ shortcut }) => matchesKey(data, shortcut));
		if (!shortcut) return false;
		void Promise.resolve()
			.then(() => shortcut.handler(runner.createContext(shortcut.extensionPath)))
			.catch((error: unknown) => {
				if (!this.lifetime.signal.aborted && runner === this.runtime.extensionRunner) this.notices.error(error);
			})
			.finally(() => this.sync());
		return true;
	}

	private refreshShortcuts(): void {
		this.shortcuts = this.runtime.extensionRunner.getShortcuts(this.keys.getEffectiveConfig());
	}

	private availableProviderCount(): number {
		return new Set(this.runtime.modelRuntime.getAvailableSnapshot().map(({ provider }) => provider)).size;
	}

	private refreshProviders(): void {
		this.providerCount = this.availableProviderCount();

		this.refreshFooter();
		this.changed();
	}

	private get agentDir(): string {
		return (
			this.options.agentDir ?? (this.options.keybindingsPath ? dirname(this.options.keybindingsPath) : getAgentDir())
		);
	}

	private workspaceThemePaths(): readonly string[] {
		const paths = this.options.themePaths;
		if (typeof paths === "function") return paths(this.session.getCwd());
		return this.session.getCwd() === this.launchCwd ? (paths ?? []) : [];
	}

	private hookDiagnostics() {
		const diagnostics = this.options.hookDiagnostics;
		return typeof diagnostics === "function" ? diagnostics() : this.startupDiagnostics ? (diagnostics ?? []) : [];
	}

	private async loadThemes(applySelection = true): Promise<void> {
		const settings = this.runtime.settingsManager;
		const revision = ++this.themeLoad;
		const previousChoice = this.themeChoice;
		await this.themes.load(
			settings,
			{
				cwd: this.session.getCwd(),
				agentDir: this.agentDir,
				trusted: this.runtime.projectTrusted,
			},
			[
				...this.workspaceThemePaths(),
				...(this.runtime.extensionResourcePaths.themePaths ?? []).map(({ path }) => path),
			],
			this.lifetime.signal,
			(error) => {
				if (this.themeLoad !== revision) return;
				if (this.acceptingInput) this.notices.error(error);
				else this.startupNotices.show(errorText(error), "warning");
			},
			() => revision === this.themeLoad,
		);
		if (!applySelection || revision !== this.themeLoad || previousChoice !== this.themeChoice) return;
		const theme = this.themes.selected(settings);
		if (theme) this.applyTheme(theme);
		else {
			const notices = this.acceptingInput ? this.notices : this.startupNotices;
			notices.show(`Theme ${settings.getThemeSetting()} is unavailable.`, "warning");
		}
		this.changed();
	}

	private async readKeybindings(): Promise<void> {
		const notices = this.acceptingInput ? this.notices : this.startupNotices;
		if (!this.options.readKeybindings) {
			const path = this.options.keybindingsPath ?? join(this.agentDir, "keybindings.json");
			let text: string | undefined;
			try {
				text = await readFile(path, "utf8");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			}
			try {
				this.keyConfig = text === undefined ? undefined : JSON.parse(text);
			} catch (error) {
				// An invalid file (a trailing comma) must not block startup or /reload.
				this.keyConfig = undefined;
				notices.show(`${path}: ${errorText(error)}. Using the default keybindings.`, "warning");
			}
		}
		this.keys.reload();
		this.refreshShortcuts();
		this.bindEditor(this.editor);
		this.transcript.invalidate();
		for (const problem of this.keys.getProblems()) notices.show(problem, "warning");
	}

	private async openExternalEditor(text: string) {
		try {
			return await editExternally(
				text,
				this.runtime.settingsManager.getExternalEditorCommand(),
				this.session.getCwd(),
				this.lifetime.signal,
				(work) => this.terminalSession.transfer(work),
			);
		} catch (error) {
			this.notices.error(error);
			return { kind: "failed", message: errorText(error) } as const;
		}
	}

	private async suspend(): Promise<void> {
		if (process.platform === "win32") {
			this.notices.show("Terminal suspension is unavailable on Windows.");
			return;
		}
		await this.terminalSession.transfer(async () => {
			process.kill(process.pid, "SIGSTOP");
		});
	}

	private showLoadedResources(): void {
		if (this.runtime.settingsManager.getQuietStartup() === true) return;
		const resources = this.runtime.resourceLoader;
		const sections = [
			["Context", resources.getContextFiles().map(({ path }) => path)],
			["Skills", resources.getSkills().skills.map(({ name }) => name)],
			["Prompts", resources.getPrompts().prompts.map(({ name }) => name)],
			["Extensions", this.runtime.extensionRunner.getExtensionPaths()],
		] as const;
		const lines = sections.flatMap(([title, items]) => (items.length ? [`[${title}]`, ...items] : []));
		if (lines.length) this.startupNotices.show(lines.join("\n"));
	}

	private showStartupWarnings(): void {
		for (const warning of this.options.startupWarnings?.() ?? []) this.startupNotices.show(warning, "warning");
	}

	private async maybeWarnAboutAnthropicSubscriptionAuth(credentialsChanged = false): Promise<void> {
		const signal = this.lifetime.signal;
		if (this.anthropicWarningShown || signal.aborted) return;
		const { model, modelRuntime, settingsManager } = this.runtime;
		const enabled = settingsManager.getAnthropicExtraUsageWarning();
		const previous = this.anthropicWarningCheck;
		if (!credentialsChanged && previous && previous.model === model && previous.enabled === enabled) return;
		const check = { model, enabled };
		this.anthropicWarningCheck = check;
		if (!enabled || model?.provider !== "anthropic") return;

		const isCurrent = () =>
			!signal.aborted &&
			!this.anthropicWarningShown &&
			this.anthropicWarningCheck === check &&
			this.runtime.model === model &&
			this.runtime.extensionRunner === this.generation &&
			this.runtime.settingsManager.getAnthropicExtraUsageWarning();
		const notices = this.acceptingInput ? this.notices : this.startupNotices;
		let subscription: boolean;
		try {
			const authCheck = await modelRuntime.checkAuth(model.provider, { signal });
			if (!isCurrent()) return;
			subscription = authCheck?.type === "oauth";
			if (!subscription) {
				const resolved = await modelRuntime.getAuth(model.provider, { signal });
				subscription =
					resolved?.auth.apiKey?.startsWith("sk-ant-oat") === true ||
					(resolved?.source === "ANTHROPIC_AUTH_TOKEN" &&
						resolved.auth.headers?.Authorization?.startsWith("Bearer sk-ant-oat") === true);
			}
		} catch {
			if (isCurrent()) {
				notices.show("Unable to check Anthropic credentials for extra usage billing.", "warning");
				this.changed();
			}
			return;
		}
		if (!subscription || !isCurrent()) return;
		this.anthropicWarningShown = true;
		notices.show(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING, "warning");
		this.changed();
	}

	private showStartupEvent(event: RuntimeEvent): void {
		switch (event.type) {
			case "resource_diagnostic": {
				const { path, message } = event.diagnostic;
				this.startupNotices.show(path ? `${path}: ${message}` : message, "warning");
				break;
			}
			case "extension_error":
				this.startupNotices.show(`${event.error.extensionPath}: ${event.error.error}`, "warning");
				break;
			case "observer_error":
				this.startupNotices.show(errorText(event.error), "warning");
				break;
			default:
				this.startupNotices.event(event);
		}
	}

	private async startupGate(): Promise<void> {
		const { initializeRuntime, initialMessage, initialImages, messages = [] } = this.options;
		const env = this.options.env ?? process.env;
		if (
			this.tui instanceof TuiMainScreen &&
			this.runtime.settingsManager.getTerminalResizeReflowMaxRows() === undefined
		)
			this.windowsVsCode = await detectWindowsVsCode(env, this.lifetime.signal);
		await this.loadThemes();
		if (initializeRuntime) await this.runtime.initialize();
		if (this.options.projectTrust?.skippedAtStartup)
			this.startupNotices.show("Project-local resources skipped because this project is untrusted.");
		this.sync();
		if (!this.runtime.model)
			this.startupNotices.show(
				"No model selected. Use /model to select a model or /login to configure credentials.",
				"warning",
			);
		this.showLoadedResources();
		this.extension.autocomplete();
		if (this.runtime.extensionResourcePaths.themePaths?.length) await this.loadThemes(false);
		this.replay(false);
		this.refreshProviders();
		await this.maybeWarnAboutAnthropicSubscriptionAuth();
		this.refreshShortcuts();
		this.input.history.loadSessionPrompts();
		await this.input.history.load();
		this.lifetime.signal.throwIfAborted();
		this.acceptingInput = true;
		this.changed();
		const pending =
			initialMessage !== undefined || initialImages?.length ? [initialMessage ?? "", ...messages] : messages;
		for (const [index, message] of pending.entries()) {
			this.lifetime.signal.throwIfAborted();
			await this.runtime
				.prompt(message, {
					images: index === 0 ? initialImages : undefined,
					streamingBehavior: "followUp",
					preflightResult: (disposition) => {
						if (disposition !== "handled" && !this.lifetime.signal.aborted) this.nameSession(message);
					},
				})
				.catch((error: unknown) => this.notices.error(error));
			this.sync();
		}
	}

	private nameSession(message: string): void {
		this.runtime.startSessionTitle(message, () => {
			if (this.lifetime.signal.aborted) return;
			this.refreshFooter();
			this.changed();
		});
	}

	private finish(code: number): void {
		this.quit.resolve(code);
		this.runtime.cancelSessionTitle();
	}

	run(): Promise<number> {
		return withHostKeybindings(this.keys, () => this.runHost());
	}

	private async runHost(): Promise<number> {
		if (this.ran) throw new Error("An interactive app can only run once");
		this.ran = true;
		const previousTheme = getActiveTheme();
		setActiveTheme(this.theme);
		const fatal = (error: unknown) => {
			if (!this.failures.includes(error)) this.failures.push(error);
			try {
				this.notices.error(error);
				this.tui.requestRender();
			} finally {
				this.finish(1);
			}
		};
		// Isolate detached extension work without hiding failures in the host itself.
		const rejected = (error: unknown) => {
			const source = extensionSource.getStore();
			if (source === undefined || this.lifetime.signal.aborted) return fatal(error);
			this.notices.show(`Extension ${source}: ${errorText(error)}`, "error");
			this.tui.requestRender();
		};
		const onAbort = () => this.finish(130);
		const signal = this.options.signal;
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		const unbindSignals = bindShutdownSignals(
			this.options.signals ?? process,
			(...[, code]) => this.finish(code),
			this.options.platform,
		);
		process.on("uncaughtException", fatal);
		process.on("unhandledRejection", rejected);
		let exitCode = 1;
		const unsubscribe = this.runtime.subscribe((event) => {
			withHostKeybindings(this.keys, () => {
				try {
					this.runtimeEvent(event);
				} catch (error) {
					fatal(error);
				}
			});
		});
		try {
			this.options.onSignalHandoff?.();
			this.runtime.bindExtensions({
				uiContext: this.extension.ui,
				beforeSessionStart: async () => {
					if (this.runtime.extensionRunner === this.generation) return;
					this.syncGeneration();
					await this.loadThemes();
				},
				runExtension: (run) => withHostKeybindings(this.keys, run),
				mode: "tui",
				shutdownHandler: () => this.finish(0),
			});
			this.watchBranch();
			this.showStartupWarnings();
			for (const { error } of this.runtime.settingsManager.drainErrors())
				this.startupNotices.show(error.message, "warning");
			this.watchSettings();
			const events = this.options.startupEvents ?? [];
			for (const event of events) this.showStartupEvent(event);
			const recovery = this.session.getTailRecovery();
			if (recovery && !this.options.initializeRuntime && !events.some(({ type }) => type === "session_recovered")) {
				this.showStartupEvent({ type: "session_recovered", recovery });
			}
			for (const diagnostic of this.hookDiagnostics()) this.startupNotices.hookDeclaration(diagnostic);
			try {
				await this.readKeybindings();
			} catch (error) {
				this.startupNotices.show(errorText(error), "warning");
			}
			this.terminalSession.start();
			this.options.projectTrust?.bindUI(this.extension.ui);
			void this.startupGate().catch((error: unknown) => {
				if (!this.lifetime.signal.aborted) fatal(error);
			});
			exitCode = await this.quit.promise;
		} catch (error) {
			fatal(error);
		} finally {
			this.lifetime.abort();
			this.runtime.cancelSessionTitle();
			this.options.projectTrust?.bindUI(undefined);
			this.feed.resetPreviews();
			this.git?.abort();
			unsubscribe();
			try {
				if (this.gitProbes.size) await Promise.all(this.gitProbes);
				this.dialogs.close();
				await this.terminalSession.waitForHandoff();
			} catch (error) {
				this.cleanupErrors.push(error);
			}
			try {
				if (this.terminalSession.started) {
					try {
						if (this.tui instanceof TuiMainScreen) {
							await this.tui.terminal.drainOutput?.();
							this.tui.renderFinalFrame();
						} else {
							this.tui.renderNow();
						}
					} catch (error) {
						fatal(error);
						exitCode = 1;
					}
				}
				const resumeHint = this.runtime.settingsManager.getFullscreenExitOutput() === "resume-hint";
				await this.terminalSession.stop(exitCode !== 0 || resumeHint);
			} catch (error) {
				this.cleanupErrors.push(error);
			}
			try {
				try {
					await this.runtime.dispose();
				} catch (error) {
					this.cleanupErrors.push(error);
				}
				if (this.settingsWatcher) await this.flushSettings(this.settingsWatcher);
				await Promise.all([...this.settingsWrites, this.input.history.flush()]);
			} finally {
				try {
					this.extension.reset();
				} catch (error) {
					this.cleanupErrors.push(error);
				}
				signal?.removeEventListener("abort", onAbort);
				unbindSignals();
				process.off("uncaughtException", fatal);
				process.off("unhandledRejection", rejected);
				setActiveTheme(previousTheme);
			}
		}
		if (this.cleanupErrors.length)
			this.failures.push(new AggregateError(this.cleanupErrors, "Interactive mode cleanup failed"));
		for (const error of this.failures) reportFailure(error, this.options);
		if (this.failures.length && exitCode === 0) return 1;
		return exitCode;
	}
}

function sameDemand(left: AnimationDemand, right: AnimationDemand): boolean {
	return (
		left.blink === right.blink &&
		left.shimmer === right.shimmer &&
		left.timers === right.timers &&
		left.deadline === right.deadline
	);
}

export async function runInteractiveMode(runtime: SessionRuntime, options?: InteractiveModeOptions): Promise<number> {
	let app: InteractiveApp;
	try {
		app = new InteractiveApp(runtime, options);
	} catch (error) {
		try {
			await runtime.dispose();
		} catch (cleanup) {
			reportFailure(new AggregateError([error, cleanup], "Interactive mode startup and cleanup failed"), options);
			return 1;
		}
		reportFailure(error, options);
		return 1;
	}
	return app.run();
}

function reportFailure(error: unknown, options?: InteractiveModeOptions): void {
	if (options?.stderr || !options?.reportError) {
		const sink = options?.stderr ?? process.stderr;
		sink.write(`notagent-lite: ${diagnosticText(error)}\n`);
	}
	options?.reportError?.(error);
}

function diagnosticText(error: unknown): string {
	if (!(error instanceof AggregateError)) return sanitizeLine(errorText(error));
	return `${sanitizeLine(error.message)} (${error.errors.map(diagnosticText).join(", ")})`;
}
