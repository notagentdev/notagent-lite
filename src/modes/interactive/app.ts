import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	Container,
	getCapabilities,
	getKeybindings,
	matchesKey,
	ProcessTerminal,
	ScrollView,
	setKeybindings,
	type Terminal,
	TruncatedText,
	TuiAltScreen,
	TuiMainScreen,
	type TuiMode,
	VStack,
} from "@better-pi/tui";
import type { ImageContent } from "@earendil-works/pi-ai";
import { getActiveTheme, setActiveTheme } from "../../compat/active-theme.ts";
import { getAgentDir, VERSION } from "../../config/index.ts";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import type { EditorFactory } from "../../extensions/index.ts";
import type { HookDeclaration, HookLoadDiagnostic } from "../../hooks/index.ts";
import {
	type AnimationDemand,
	AnimationScheduler,
	AppKeybindingsManager,
	CombinedProvider,
	CustomEditor,
	createKeybindingHints,
	createTrustPrompt,
	FileReferenceProvider,
	Footer,
	type FooterState,
	getEditorTheme,
	mergeDemand,
	NO_ANIMATION,
	PendingMessages,
	SlashCommandProvider,
	StartupHeader,
	StatusRegion,
	sanitizeLine,
	Theme,
	Transcript,
	type TrustChoice,
} from "../../ui/index.ts";
import { findFiles } from "./attachments.ts";
import { createCommands } from "./commands.ts";
import { Dialogs, type DisposableComponent } from "./dialogs.ts";
import { createExtensionUI } from "./extension-ui.ts";
import { watchGitBranch } from "./git-branch.ts";
import { createInput } from "./input.ts";
import { errorText, Notices } from "./notices.ts";
import { copyText, editExternally } from "./platform.ts";
import { ShellPreview } from "./shell-preview.ts";
import { TerminalSession } from "./terminal-session.ts";
import { Themes } from "./themes.ts";
import { TranscriptFeed } from "./transcript-feed.ts";
import { WorkingStatus } from "./working-status.ts";

type TrustOptions = {
	decision: "trusted" | "untrusted" | "undecided";
	apply(choice: TrustChoice, signal: AbortSignal): void | Promise<void>;
};

export interface InteractiveModeOptions {
	terminal?: Terminal;
	tuiMode?: TuiMode;
	/** The CLI can delay SessionStart until the renderer and trust gate are mounted. */
	initializeRuntime?: boolean;
	trust?: TrustOptions;
	themes?: () => readonly Theme[];
	themePaths?: readonly string[];
	agentDir?: string;
	hooks?: () => readonly HookDeclaration[];
	hookDiagnostics?: readonly HookLoadDiagnostic[];
	startupEvents?: readonly RuntimeEvent[];
	keybindingsPath?: string;
	readKeybindings?: () => unknown;
	copyText?: (text: string) => Promise<void>;
	pasteImage?: () => Promise<ImageContent | undefined>;
	workspaceInFooter?: boolean;
	initialMessage?: string;
	initialImages?: ImageContent[];
	messages?: readonly string[];
	signal?: AbortSignal;
	reportError?: (error: unknown) => void;
}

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
	private readonly shells: ShellPreview;
	private readonly statuses = new Container();
	private readonly startup: StartupHeader;
	private readonly pending: PendingMessages;
	private readonly status: StatusRegion;
	private readonly working: WorkingStatus;
	private readonly footer: Footer;
	private readonly feed: TranscriptFeed;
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
	private trackedLeaf: string | null;
	private theme: Theme;
	private git?: AbortController;
	private branch?: string;
	private customHeader?: DisposableComponent;
	private customFooter?: DisposableComponent;
	private runStartedAt?: number;
	private compactionId?: string;
	private expanded = false;
	private ran = false;
	private demand = NO_ANIMATION;
	private keyConfig: unknown;
	private providerCount = 0;
	private programStatus = "";
	private focused = true;
	private readonly cleanupErrors: unknown[] = [];
	private acceptingInput = false;
	private title?: string;

	constructor(runtime: SessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtime = runtime;
		this.options = options;
		this.session = runtime.sessionManager;
		this.trackedLeaf = this.session.getLeafId();
		this.generation = runtime.extensionRunner;
		const settings = runtime.settingsManager;
		const terminal = options.terminal ?? new ProcessTerminal();
		const mode = options.tuiMode ?? settings.getSettings().tuiMode ?? "regular";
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
				: new TuiMainScreen(terminal, settings.getShowHardwareCursor());
		this.tui.setClearOnShrink(settings.getClearOnShrink());
		this.keys = new AppKeybindingsManager({
			platform: { os: process.platform, wsl: Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) },
			readUserConfig: () => (options.readKeybindings ? options.readKeybindings() : this.keyConfig),
		});
		this.themes = new Themes(settings, options.themes);
		this.theme = this.themes.selected(settings) ?? this.themes.fallback();
		this.scheduler = new AnimationScheduler<ReturnType<typeof setTimeout>>(
			{ now: Date.now, setTimeout, clearTimeout },
			() => {
				this.dialogs.checkExpiry();
				this.tui.requestRender();
			},
		);
		this.terminalSession = new TerminalSession({
			tui: this.tui,
			signal: this.lifetime.signal,
			onStart: () => {
				this.programStatus = "";
				if (this.title !== undefined) this.tui.terminal.setTitle(this.title);
				this.scheduler.start();
				this.changed();
			},
			onStop: () => this.scheduler.stop(),
		});
		const host = this;
		const hints = createKeybindingHints(
			{ fg: (color, line) => host.theme.fg(color, line) },
			this.keys,
			process.platform === "darwin",
		);
		this.transcript = new Transcript({
			theme: this.theme,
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
				get showImages() {
					return host.runtime.settingsManager.getShowImages();
				},
				get imageWidthCells() {
					return host.runtime.settingsManager.getImageWidthCells();
				},
			},
			onInvalidate: () => this.tui.requestRender(),
		});
		this.feed = new TranscriptFeed(this.transcript, runtime);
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
		});
		this.working = new WorkingStatus(this.status, this.scheduler);
		this.footer = new Footer(this.theme, this.footerState());
		this.dialogs = new Dialogs(this.tui, () => this.changed());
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
			tui: this.tui,
			dialogs: this.dialogs,
			keys: this.keys,
			clock: { current: () => ({ ...this.scheduler.current(), now: Date.now() }) },
			theme: () => this.theme,
			themes: () => this.themes.list().flatMap(({ name, sourcePath }) => (name ? [{ name, path: sourcePath }] : [])),
			getTheme: (name) => this.themes.get(name),
			setTheme: (input) => {
				const theme = typeof input === "string" ? this.themes.get(input) : input;
				if (!(theme instanceof Theme))
					return {
						success: false,
						error: typeof input === "string" ? `Unknown theme ${input}` : "Theme must be created by better-pi",
					};
				try {
					if (typeof input === "string") this.runtime.settingsManager.setTheme(input);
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
				this.dialogs.setEditor(next);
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
				if (label !== undefined)
					this.notices.show("The transcript view lacks a custom collapsed-thinking label.", "warning");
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
				this.notices.show(message, type === "error" || type === "warning" ? type : "status");
				this.changed();
			},
			setTitle: (title) => {
				if (this.lifetime.signal.aborted) return;
				this.title = sanitizeLine(title);
				if (this.terminalSession.started) this.tui.terminal.setTitle(this.title);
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
				getAvailableProviderCount: () => this.providerCount,
				getExtensionStatuses: () => new Map(),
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
			quit: () => this.quit.resolve(0),
			copy: async () => {
				if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection() && !this.tui.getCopyOnSelect()) {
					await this.tui.copyActiveSelectionToClipboard();
					return;
				}
				if (!this.feed.lastAnswer) return this.notices.show("No assistant answer to copy.");
				await clipboard(this.feed.lastAnswer);
				this.notices.show("Copied the last assistant answer.");
			},
			hooks: () => options.hooks?.(),
			previewTheme: (name) => {
				const theme = this.themes.get(name);
				if (theme) this.applyTheme(theme);
			},
			toggleThinking: (hide) => this.setThinkingHidden(hide),
		});
		this.input = createInput({
			runtime,
			signal,
			editor: () => this.editor,
			notices: this.notices,
			command: this.commands.dispatch,
			shell: (text) => this.shells.execute(text),
			edit: (text) => this.openExternalEditor(text),
			quit: () => this.quit.resolve(0),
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
		this.bindEditor(this.editor);
		this.dialogs.setEditor(this.editor);
		this.extension.ui.setFooter(undefined);
		this.mountHeader();
		this.mountLayout();
		this.tui.setSuspendSignalHandler(this.input.suspend);
		this.tui.onTerminalColorSchemeChange((appearance) => {
			this.themes.setAppearance(appearance);
			const theme = this.themes.selected(this.runtime.settingsManager);
			if (theme && !this.dialogs.active) this.applyTheme(theme);
		});
		this.tui.setTerminalColorSchemeNotifications(true);
		this.tui.addInputListener((data) => {
			if (!this.acceptingInput && !this.dialogs.active) return { consume: true };
			if (data === "\x1b[I" || data === "\x1b[O") {
				this.focused = data === "\x1b[I";
				this.scheduler.setBlinkAllowed(this.focused && !this.dialogs.active);
				return { consume: true };
			}
			return undefined;
		});
	}

	get isAcceptingInput(): boolean {
		return this.acceptingInput && !this.lifetime.signal.aborted;
	}

	private mountLayout(): void {
		const document = new VStack([this.header, this.transcript]);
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
			const scroll = new ScrollView(document, {
				follow: "end",
				primary: true,
				scrollbar: this.runtime.settingsManager.getFullscreenScrollbar(),
				scrollbarThumbStyle: (line) => this.theme.style(line, { bg: this.theme.colors.scrollbarThumb }),
			});
			this.tui.setLayoutRoot(new VStack([{ component: scroll, grow: 1 }, ...dock]));
		} else {
			this.tui.addChild(document);
			for (const component of dock) this.tui.addChild(component);
		}
	}

	private startupInfo() {
		const model = this.runtime.model;
		return {
			appName: "better-pi",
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
	}

	private footerState(): FooterState {
		const { model, modelRuntime } = this.runtime;
		const contextWindow = model?.contextWindow ?? 0;
		const tokens = this.feed.contextTokens;
		return {
			usage: this.feed.usage,
			latestPrompt: this.feed.latestPrompt,
			subscription: model ? modelRuntime.isUsingSubscription(model.provider) : false,
			contextPercent: contextWindow > 0 && tokens !== undefined ? (100 * tokens) / contextWindow : undefined,
			contextWindow,
			model,
			thinkingLevel: this.runtime.thinkingLevel,
			providerCount: this.providerCount,
			backgroundShells: 0,
			workspace: this.options.workspaceInFooter
				? { cwd: this.session.getCwd(), homeDir: homedir(), branch: this.branch }
				: undefined,
			sessionName: this.runtime.sessionName,
		};
	}

	private refreshStatuses(): void {
		this.statuses.clear();
		for (const value of this.extension.statuses.values()) {
			this.statuses.addChild(new TruncatedText(this.theme.fg("dim", sanitizeLine(value)), 2, 0));
		}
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
		this.tui.terminal.setProgramStatus({ state, app: "better-pi", ...blocked });
	}

	private sync(): void {
		if (this.lifetime.signal.aborted) return;
		this.syncGeneration();
		this.syncLeaf();
		this.refreshFooter();
		this.refreshPending();
		this.tui.setShowHardwareCursor(this.runtime.settingsManager.getShowHardwareCursor());
		this.changed();
	}

	private refreshFooter(): void {
		this.footer.setState(this.footerState());
	}
	private refreshPending(): void {
		this.pending.setState({
			steering: this.runtime.getSteeringMessages(),
			followUp: this.runtime.getFollowUpMessages(),
			dequeueKey: this.keys.keyDisplayText("app.message.dequeue"),
		});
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
		this.generation = generation;
		this.session = this.runtime.sessionManager;
		this.dialogs.reset();
		this.footerListeners.clear();
		this.extension.reset();
		this.shells.clear();
		this.extension.autocomplete();
		this.bindEditor(this.editor);
		this.refreshProviders();
		this.watchBranch();
		this.runStartedAt = undefined;
		this.status.setState(undefined);
		this.compactionId = undefined;
		this.replay();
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

	private replay(): void {
		this.feed.replay();
		this.trackedLeaf = this.session.getLeafId();
		this.transcript.setHideThinking(this.runtime.settingsManager.getHideThinkingBlock());
		if (this.tui instanceof TuiAltScreen) {
			this.tui.resetTextSelection();
			this.tui.scrollToBottom();
		}
		this.tui.requestRender(true);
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
		this.shells.setTheme(theme);
		this.startup.setTheme(theme);
		this.footer.setTheme(theme);
		this.pending.setTheme(theme);
		this.status.setTheme(theme);
		this.extension.ui.setEditorComponent(this.extension.ui.getEditorComponent());
		this.refreshStatuses();
	}

	private watchBranch(): void {
		this.git?.abort();
		this.git = new AbortController();
		this.branch = undefined;
		this.startup.setInfo(this.startupInfo());
		const { signal } = this.git;
		const report = (error: unknown) => {
			if (signal.aborted || this.lifetime.signal.aborted) return;
			this.notices.error(error);
			this.changed();
		};
		void watchGitBranch(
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
	}

	private runtimeEvent(event: RuntimeEvent): void {
		if (this.lifetime.signal.aborted) return;
		const oldGeneration = this.generation;
		this.syncGeneration();
		if (oldGeneration === this.generation) this.feed.event(event);
		this.notices.event(event);
		this.shells.event(event);
		const now = Date.now();
		switch (event.type) {
			case "agent_start":
				this.runStartedAt ??= now;
				this.working.started(this.runStartedAt);
				break;
			case "agent_settled":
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
		}
		if (event.type === "message_end" || event.type === "entry_appended" || event.type === "compaction_end")
			this.trackedLeaf = this.session.getLeafId();
		if (event.type !== "message_update" && event.type !== "tool_execution_update") this.refreshFooter();
		this.changed();
	}

	private restoreWorking(): void {
		if (this.runStartedAt === undefined) this.status.setState(undefined);
		else this.working.started(this.runStartedAt);
	}

	private bindEditor(editor: ReturnType<EditorFactory>): void {
		this.input.bind(editor);
		if (!(editor instanceof CustomEditor)) return;
		const shortcuts = this.runtime.extensionRunner.getShortcuts(this.keys.getEffectiveConfig());
		editor.onExtensionShortcut = (data) => {
			for (const shortcut of shortcuts.values()) {
				if (!matchesKey(data, shortcut.shortcut)) continue;
				const runner = this.runtime.extensionRunner;
				void Promise.resolve()
					.then(() => shortcut.handler(runner.createContext(shortcut.extensionPath)))
					.catch((error: unknown) => {
						if (!this.lifetime.signal.aborted) this.notices.error(error);
					})
					.finally(() => this.sync());
				return true;
			}
			return false;
		};
	}

	private refreshProviders(): void {
		const count = new Set(this.runtime.modelRuntime.getAvailableSnapshot().map(({ provider }) => provider)).size;
		this.providerCount = count;
		this.refreshFooter();
		this.changed();
	}

	private get agentDir(): string {
		return (
			this.options.agentDir ?? (this.options.keybindingsPath ? dirname(this.options.keybindingsPath) : getAgentDir())
		);
	}

	private async loadThemes(): Promise<void> {
		const settings = this.runtime.settingsManager;
		await this.themes.load(
			settings,
			{
				cwd: this.session.getCwd(),
				agentDir: this.agentDir,
				trusted: this.runtime.projectTrusted,
			},
			[
				...(this.options.themePaths ?? []),
				...(this.runtime.extensionResourcePaths.themePaths ?? []).map(({ path }) => path),
			],
			this.lifetime.signal,
			(error) => this.notices.error(error),
		);
		const theme = this.themes.selected(settings);
		if (theme) this.applyTheme(theme);
		else this.notices.show(`Theme ${settings.getThemeSetting()} is unavailable.`, "warning");
		this.changed();
	}

	private async readKeybindings(): Promise<void> {
		if (!this.options.readKeybindings) {
			try {
				this.keyConfig = JSON.parse(
					await readFile(this.options.keybindingsPath ?? join(this.agentDir, "keybindings.json"), "utf8"),
				);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				this.keyConfig = undefined;
			}
		}
		this.keys.reload();
		this.bindEditor(this.editor);
		this.transcript.invalidate();
		for (const problem of this.keys.getProblems()) this.notices.show(problem, "warning");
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
		if (lines.length) this.notices.show(lines.join("\n"));
	}

	private async startupGate(): Promise<void> {
		const { trust, initializeRuntime, initialMessage, initialImages, messages = [] } = this.options;
		if (trust?.decision === "undecided") {
			const choice = await this.dialogs.open<TrustChoice>(
				(done) =>
					createTrustPrompt(
						{ theme: this.theme, keybindings: this.keys },
						{
							cwd: this.session.getCwd(),
							onSelect: done,
							onCancel: () => done("deny"),
						},
					),
				() => "deny",
				{ blocked: { kind: "permission", message: "Trust this project?" } },
			);
			this.lifetime.signal.throwIfAborted();
			await trust.apply(choice, this.lifetime.signal);
			this.syncGeneration();
			this.notices.trust(choice !== "deny");
		} else if (trust) this.notices.trust(trust.decision === "trusted");
		if (initializeRuntime || trust?.decision === "undecided") await this.runtime.initialize();
		this.sync();
		if (!this.runtime.model)
			this.notices.show(
				"No model selected. Use /model to select a model or /login to configure credentials.",
				"warning",
			);
		this.showLoadedResources();
		this.extension.autocomplete();
		await this.loadThemes();
		this.refreshProviders();
		this.acceptingInput = true;
		this.changed();
		const pending =
			initialMessage !== undefined || initialImages?.length ? [initialMessage ?? "", ...messages] : messages;
		for (const [index, message] of pending.entries()) {
			this.lifetime.signal.throwIfAborted();
			await this.runtime
				.prompt(message, { images: index === 0 ? initialImages : undefined, streamingBehavior: "followUp" })
				.catch((error: unknown) => this.notices.error(error));
			this.sync();
		}
	}

	async run(): Promise<number> {
		if (this.ran) throw new Error("An interactive app can only run once");
		this.ran = true;
		const previousKeys = getKeybindings();
		const previousTheme = getActiveTheme();
		setKeybindings(this.keys);
		setActiveTheme(this.theme);
		const fatal = (error: unknown) => {
			try {
				this.notices.error(error);
				this.tui.requestRender();
			} finally {
				this.quit.resolve(1);
			}
		};
		const onAbort = () => this.quit.resolve(130);
		const signal = this.options.signal;
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		const sigint = () => this.quit.resolve(130);
		const sigterm = () => this.quit.resolve(143);
		const sighup = () => this.quit.resolve(129);
		process.on("SIGINT", sigint);
		process.on("SIGTERM", sigterm);
		process.on("SIGHUP", sighup);
		process.on("uncaughtException", fatal);
		process.on("unhandledRejection", fatal);
		let exitCode = 1;
		const unsubscribe = this.runtime.subscribe((event) => {
			try {
				this.runtimeEvent(event);
			} catch (error) {
				fatal(error);
			}
		});
		try {
			this.runtime.bindExtensions({
				uiContext: new Proxy(this.extension.ui, {
					get: (target, key) => {
						this.syncGeneration();
						return Reflect.get(target, key);
					},
				}),
				mode: "tui",
				shutdownHandler: () => this.quit.resolve(0),
			});
			this.replay();
			this.watchBranch();
			const events = this.options.startupEvents ?? [];
			for (const event of events) this.notices.event(event);
			const recovery = this.session.getTailRecovery();
			if (recovery && !this.options.initializeRuntime && !events.some(({ type }) => type === "session_recovered")) {
				this.notices.event({ type: "session_recovered", recovery });
			}
			for (const diagnostic of this.options.hookDiagnostics ?? []) this.notices.hookDeclaration(diagnostic);
			try {
				await this.readKeybindings();
			} catch (error) {
				this.notices.error(error);
			}
			this.terminalSession.start();
			void this.startupGate().catch((error: unknown) => {
				if (!this.lifetime.signal.aborted) fatal(error);
			});
			exitCode = await this.quit.promise;
		} catch (error) {
			fatal(error);
		} finally {
			this.lifetime.abort();
			this.git?.abort();
			unsubscribe();
			try {
				this.dialogs.close();
				await this.terminalSession.waitForHandoff();
			} catch (error) {
				this.cleanupErrors.push(error);
			}
			try {
				if (this.terminalSession.started) {
					try {
						this.tui.renderNow();
					} catch (error) {
						fatal(error);
						exitCode = 1;
					}
				}
				const resumeHint = this.runtime.settingsManager.getFullscreenExitOutput() === "resume-hint";
				await this.terminalSession.stop(exitCode !== 0 || resumeHint);
				if (exitCode === 0 && resumeHint && this.tui instanceof TuiAltScreen && this.runtime.sessionFile) {
					await this.terminalSession.showResumeHint(this.runtime.sessionFile);
				}
			} catch (error) {
				this.cleanupErrors.push(error);
			}
			try {
				await this.runtime.dispose();
				await this.runtime.settingsManager.flush();
			} catch (error) {
				this.cleanupErrors.push(error);
			} finally {
				try {
					this.extension.reset();
				} catch (error) {
					this.cleanupErrors.push(error);
				}
				signal?.removeEventListener("abort", onAbort);
				process.off("SIGINT", sigint);
				process.off("SIGTERM", sigterm);
				process.off("SIGHUP", sighup);
				process.off("uncaughtException", fatal);
				process.off("unhandledRejection", fatal);
				setKeybindings(previousKeys);
				setActiveTheme(previousTheme);
			}
		}
		if (this.cleanupErrors.length) {
			const error = new AggregateError(this.cleanupErrors, "Interactive mode cleanup failed");
			this.notices.error(error);
			this.options.reportError?.(error);
			return exitCode || 1;
		}
		return exitCode;
	}
}

function sameDemand(left: AnimationDemand, right: AnimationDemand): boolean {
	return left.blink === right.blink && left.shimmer === right.shimmer && left.timers === right.timers;
}

export async function runInteractiveMode(runtime: SessionRuntime, options?: InteractiveModeOptions): Promise<number> {
	return new InteractiveApp(runtime, options).run();
}
