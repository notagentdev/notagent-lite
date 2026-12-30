import { homedir } from "node:os";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Component } from "@notagent-lite/tui";
import { experimentalFeatures, experimentalNames, isExperimentalFeature } from "../../config/index.ts";
import { CompactionUnavailableError, type SessionRuntime } from "../../core/index.ts";
import type { ExtensionUIContext } from "../../extensions/index.ts";
import type { HookDeclaration } from "../../hooks/index.ts";
import { getResourceCommands } from "../../resources/index.ts";
import { type SessionListProgress, SessionManager } from "../../session/index.ts";
import {
	type ChatCommand,
	createThemeSelector,
	createThinkingSelector,
	createUserMessageSelector,
	type DialogContext,
	InputDialog,
	ListSelector,
	lastRequestCacheHitRate,
	type ModelOption,
	ModelSelector,
	SessionSelector,
	SettingsSelector,
	TreeSelector,
} from "../../ui/index.ts";
import type { InteractiveProjectTrust } from "./index.ts";
import { authCommands } from "./login.ts";
import type { Notices } from "./notices.ts";
import { messageText } from "./transcript-feed.ts";

interface CommandHost {
	runtime: SessionRuntime;
	context(): DialogContext;
	choose<T>(factory: (done: (value?: T) => void) => Component, signal?: AbortSignal): Promise<T | undefined>;
	ui: ExtensionUIContext;
	notices: Notices;
	sync(): void;
	replay(): void;
	refreshSession(): Promise<void>;
	reload(): Promise<void>;
	quit(): void;
	copy(): Promise<void>;
	hooks(): readonly HookDeclaration[] | undefined;
	credentialsChanged(): void;
	changed(): void;
	openBrowser(url: string): Promise<boolean>;
	copyText(text: string): Promise<void>;
	previewTheme(name: string): void;
	toggleThinking(hide: boolean): void;
	redrawMarkdown?(): void;
	reloadHistory(): void;
	restoreAttachments(text?: string, images?: ImageContent[]): void;
	signal: AbortSignal;
	projectTrust?: InteractiveProjectTrust;
}

interface Command {
	description: string;
	run(args: string): void | Promise<void>;
}

export function createCommands(host: CommandHost) {
	const { runtime, choose, ui, notices } = host;
	const restoreDraft = (draft: { editorText?: string; editorImages?: ImageContent[] }) => {
		if (draft.editorText !== undefined) ui.setEditorText(draft.editorText);
		host.restoreAttachments(draft.editorText, draft.editorImages);
	};
	// The last model the user picks becomes the global default, so the next start opens with it.
	const setModel = async (selected: ModelOption, source: "command" | "picker") => {
		const model = runtime.modelRuntime.getModel(selected.provider, selected.id);
		if (!model) throw new Error(`Unknown model ${selected.provider}/${selected.id}`);
		await runtime.setModel(model, { persist: true, source });
	};
	const model = async (query: string) => {
		const available = await runtime.modelRuntime.getAvailable(undefined, { signal: host.signal });
		const exact =
			available.find(({ provider, id }) => `${provider}/${id}` === query) ??
			(available.filter(({ id }) => id === query).length === 1 ? available.find(({ id }) => id === query) : undefined);
		if (exact) return setModel(exact, "command");
		const choice = await choose<ModelOption>(
			(done) =>
				new ModelSelector(host.context(), {
					current: runtime.model,
					models: available,
					scopedModels: runtime.scopedModels.map(({ model }) => model),
					initialQuery: query,
					onSelect: done,
					onCancel: () => done(),
				}),
		);
		if (choice) await setModel(choice, "picker");
	};

	const thinking = async (args: string) => {
		const levels = runtime.getAvailableThinkingLevels();
		const value = args
			? levels.find((level) => level === args)
			: await choose<(typeof levels)[number]>((done) =>
					createThinkingSelector(host.context(), {
						levels,
						current: runtime.thinkingLevel,
						onSelect: done,
						onCancel: () => done(),
					}),
				);
		if (value) await runtime.setThinkingLevel(value);
		else if (args) throw new Error(`Unsupported thinking level: ${args}`);
	};

	const refreshSwitchedSession = async () => {
		await host.refreshSession();
		if (!runtime.model) notices.noModel();
	};

	const resume = async () => {
		const session = runtime.sessionManager;
		const cwd = session.getCwd();
		const dir = session.getSessionDir() || undefined;
		const skipped = new Set<string>();
		const progress: SessionListProgress = (_loaded, _total, _sessions, paths) => {
			for (const path of paths ?? []) skipped.add(path);
		};
		const [currentSessions, allSessions] = await Promise.all([
			SessionManager.list(cwd, dir, progress, host.signal),
			session.usesDefaultSessionDir()
				? SessionManager.listAll(progress, host.signal)
				: dir
					? SessionManager.listAll(dir, progress, host.signal)
					: Promise.resolve([]),
		]);
		if (skipped.size) {
			const paths = [...skipped].slice(0, 3).map((path) => path.replace(/[\p{Cc}\p{Cf}]/gu, " "));
			notices.show(
				`Could not read ${skipped.size} session path(s): ${paths.join(", ")}${skipped.size > 3 ? " …" : ""}`,
				"warning",
			);
		}
		const selected = await choose<string>(
			(done) =>
				new SessionSelector(host.context(), {
					currentSessions,
					allSessions,
					currentSessionPath: runtime.sessionFile,
					now: Date.now(),
					homeDir: homedir(),
					onSelect: (session) => done(session.path),
					onCancel: () => done(),
				}),
		);
		if (!selected) return;
		const result = await runtime.switchSession(selected);
		if (!result.cancelled) await refreshSwitchedSession();
	};

	const fork = async () => {
		const messages = runtime.sessionManager
			.getBranch()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "user"
					? [{ entryId: entry.id, text: messageText(entry.message.content) }]
					: [],
			);
		if (!messages.length) return notices.show("No user messages to fork from.");
		const id = await choose<string>((done) =>
			createUserMessageSelector(host.context(), {
				messages,
				onSelect: done,
				onCancel: () => done(),
			}),
		);
		if (!id) return;
		const result = await runtime.fork(id);
		if (result.cancelled) return;
		await host.refreshSession();
		restoreDraft(result);
	};

	const chooseTreeEntry = (session: SessionManager, initialSelectedId?: string) =>
		choose<string>((done) => {
			const selector = new TreeSelector(host.context(), {
				roots: session.getTree(),
				currentLeafId: session.getLeafId(),
				initialSelectedId,
				homeDir: homedir(),
				initialFilter: runtime.settingsManager.getTreeFilterMode(),
				onSelect: done,
				onCancel: () => done(),
				onEditLabel(entry, label) {
					const edit = async () => {
						const value = await choose<string>(
							(finish) =>
								new InputDialog(host.context(), {
									title: "Edit tree label",
									initialValue: label,
									onDone: finish,
								}),
						);
						if (value === undefined || runtime.sessionManager !== session) return;
						const clean = value.trim() || undefined;
						const id = await session.appendLabelChange(entry, clean);
						selector.setLabel(entry, clean, session.getEntry(id)?.timestamp);
					};
					void edit()
						.catch((error: unknown) => notices.error(error))
						.finally(host.sync);
				},
			});
			return selector;
		});
	const summaryChoices = ["No summary", "Summarize", "Summarize with custom prompt"] as const;
	const chooseSummary = () =>
		choose<(typeof summaryChoices)[number]>(
			(done) =>
				new ListSelector(host.context(), {
					title: "Summarize branch?",
					items: summaryChoices,
					label: (choice) => choice,
					onSelect: done,
					onCancel: () => done(),
				}),
		);

	const tree = async () => {
		const session = runtime.sessionManager;
		if (!session.getTree().length) return notices.show("The session tree is empty.");
		let selectedId: string | undefined;
		while (runtime.sessionManager === session && !host.signal.aborted) {
			const id = await chooseTreeEntry(session, selectedId);
			if (!id || runtime.sessionManager !== session) return;
			if (id === session.getLeafId()) return notices.show("Already at this point");
			selectedId = id;
			let options: Parameters<SessionRuntime["navigateTree"]>[1];
			if (!runtime.settingsManager.getBranchSummarySkipPrompt()) {
				const choice = await chooseSummary();
				if (choice === undefined) continue;
				if (choice === "Summarize with custom prompt") {
					const customInstructions = await choose<string>(
						(done) => new InputDialog(host.context(), { title: "Custom summarization instructions", onDone: done }),
					);
					if (customInstructions === undefined) continue;
					options = { summarize: true, customInstructions };
				} else {
					options = { summarize: choice === "Summarize" };
				}
			}
			if (runtime.sessionManager !== session || host.signal.aborted) return;
			const result = options === undefined ? await runtime.navigateTree(id) : await runtime.navigateTree(id, options);
			if (result.cancelled) return;
			host.replay();
			restoreDraft(result);
			return;
		}
	};

	const name = async (args: string) => {
		const currentName = runtime.sessionName ?? runtime.sessionTitlePreview;
		runtime.cancelSessionTitle();
		const value =
			args ||
			(await choose<string>(
				(done) =>
					new InputDialog(host.context(), {
						title: "Session name",
						initialValue: currentName,
						onDone: done,
					}),
			));
		if (value !== undefined) {
			await runtime.setSessionName(value);
			notices.show(value.trim() ? `Session named ${value.trim()}.` : "Session name cleared.");
		}
	};

	const session = () => {
		const stats = runtime.getSessionStats();
		const { tokens, cacheHitRate } = stats;
		const latest = runtime.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
		const latestRate =
			latest?.type === "message" && latest.message.role === "assistant"
				? lastRequestCacheHitRate(latest.message.usage)
				: undefined;
		notices.show(
			[
				`Session ${stats.sessionId}${runtime.sessionName ? ` (${runtime.sessionName})` : ""}`,
				stats.sessionFile ?? "In-memory session",
				`${stats.userMessages} user, ${stats.assistantMessages} assistant, ${stats.toolCalls} tool calls, ${stats.toolResults} tool results`,
				`Tokens: ${tokens.input} input, ${tokens.output} output, ${tokens.cacheRead} cache read, ${tokens.cacheWrite} cache write, ${tokens.total} total`,
				`Session cache hit rate: ${formatCacheRate(cacheHitRate === null ? undefined : 100 * cacheHitRate)}`,
				`Last request cache hit rate: ${formatCacheRate(latestRate)} · Cost: $${stats.cost.toFixed(3)}`,
			].join("\n"),
		);
	};

	const settings = async () => {
		const manager = runtime.settingsManager;
		await choose<never>(
			(done) =>
				new SettingsSelector(host.context(), {
					settings: [
						{ kind: "boolean", id: "compaction", label: "Automatic compaction", value: runtime.autoCompactionEnabled },
						{ kind: "boolean", id: "contextFolding", label: "Context folding", value: runtime.contextFoldingEnabled },
						{
							kind: "boolean",
							id: "automaticFolding",
							label: "Automatic folding",
							value: manager.getAutomaticFolding(),
						},
						{ kind: "boolean", id: "retry", label: "Automatic retry", value: runtime.autoRetryEnabled },
						{
							kind: "boolean",
							id: "autoSessionName",
							label: "Automatic session names",
							value: manager.getAutoSessionName(),
						},
						{
							kind: "boolean",
							id: "prompt-history",
							label: "Save prompt history",
							value: manager.getHistorySettings().persistence === "save-all",
						},
						{
							kind: "boolean",
							id: "notifications",
							label: "Terminal notifications",
							value: manager.getNotificationSettings().enabled,
						},
						{ kind: "boolean", id: "thinking", label: "Hide thinking blocks", value: manager.getHideThinkingBlock() },
						{
							kind: "boolean",
							id: "anthropic-extra-usage",
							label: "Anthropic extra usage",
							description: "Warn when Anthropic subscription auth may use paid extra usage",
							value: manager.getAnthropicExtraUsageWarning(),
						},
						{
							kind: "boolean",
							id: "shell-file-changes",
							label: "File changes of shell commands",
							description: "List the files that changed in the Git repository while a command ran",
							value: manager.getShellFileChanges(),
						},
						{
							kind: "boolean",
							id: "shell-edits",
							label: "Prefer shell edits",
							description:
								"Tell the model to make small file changes with sed or a script; applies after /new or /reload",
							value: manager.getShellEdits(),
						},
						{
							kind: "boolean",
							id: "claude-hooks",
							label: "Hooks of Claude Code",
							description:
								"Also run the hooks in the Claude Code settings of the user and of trusted projects; applies after /new or /reload",
							value: manager.getClaudeHooks().user === true && manager.getClaudeHooks().project === true,
						},
						{
							kind: "enum",
							id: "steering",
							label: "Steering mode",
							value: runtime.steeringMode,
							values: ["one-at-a-time", "all"],
						},
						{
							kind: "enum",
							id: "followUp",
							label: "Follow-up mode",
							value: runtime.followUpMode,
							values: ["one-at-a-time", "all"],
						},
						{
							kind: "enum",
							id: "tui",
							label: "Terminal mode on next launch",
							value: manager.getTuiMode(),
							values: ["regular", "fullscreen"],
						},
						{ kind: "boolean", id: "showLinkUrls", label: "Show link URLs", value: manager.getShowLinkUrls() },
					],
					onChange(id, value) {
						switch (id) {
							case "compaction":
								runtime.setAutoCompactionEnabled(value === true);
								break;
							case "contextFolding":
								runtime.setContextFoldingEnabled(value === true);
								break;
							case "automaticFolding":
								manager.setAutomaticFolding(value === true);
								break;
							case "retry":
								runtime.setAutoRetryEnabled(value === true);
								break;
							case "autoSessionName":
								manager.setAutoSessionName(value === true);
								if (value !== true) runtime.cancelSessionTitle();
								break;
							case "shell-file-changes":
								manager.setShellFileChanges(value === true);
								break;
							case "shell-edits":
								manager.setShellEdits(value === true);
								break;
							case "claude-hooks":
								manager.setClaudeHooks(value === true);
								break;
							case "prompt-history":
								manager.setHistoryPersistence(value === true ? "save-all" : "none");
								host.reloadHistory();
								break;
							case "showLinkUrls":
								manager.setShowLinkUrls(value === true);
								host.redrawMarkdown?.();
								break;
							case "notifications":
								manager.setNotificationsEnabled(value === true);
								break;
							case "thinking":
								host.toggleThinking(value === true);
								break;
							case "anthropic-extra-usage":
								manager.setAnthropicExtraUsageWarning(value === true);
								break;
							case "steering":
								runtime.setSteeringMode(value === "all" ? "all" : "one-at-a-time");
								break;
							case "followUp":
								runtime.setFollowUpMode(value === "all" ? "all" : "one-at-a-time");
								break;
							case "tui":
								manager.setTuiMode(value === "fullscreen" ? "fullscreen" : "regular");
								break;
						}
						host.sync();
					},
					onClose: () => done(),
				}),
		);
	};

	const experimental = async () => {
		const manager = runtime.settingsManager;
		const saved = manager.getExperimentalSettings();
		await choose<never>(
			(done) =>
				new SettingsSelector(host.context(), {
					title: "Experimental features",
					settings: experimentalNames.map((name) => ({
						kind: "enum",
						id: name,
						label: name,
						description: `${experimentalFeatures[name].description}\nRisk: ${experimentalFeatures[name].risk}`,
						value: saved[name] ? "on" : "off",
						values: ["off", "on"],
					})),
					changeNotice: runtime.experimentalOverride
						? "Changes apply to new sessions. /new keeps this process’s --experimental override."
						: "Changes apply to new sessions. Use /new to start one.",
					onChange(name, value) {
						if (isExperimentalFeature(name)) manager.setExperimentalFeature(name, value === "on");
						host.sync();
					},
					onClose: () => {
						// A following /new can load a fresh file-backed settings manager.
						void manager.flush().then(
							() => done(),
							(error) => {
								notices.error(error);
								done();
							},
						);
					},
				}),
		);
	};

	const theme = async (args: string) => {
		const original = ui.theme;
		const choice =
			args ||
			(await choose<string>((done) =>
				createThemeSelector(host.context(), {
					themes: ui.getAllThemes().map(({ name }) => name),
					current: original.name ?? "",
					onPreview: host.previewTheme,
					onSelect: done,
					onCancel: () => done(),
				}),
			));
		const result = ui.setTheme(choice || original);
		if (!result.success) throw new Error(result.error);
	};

	const auth = authCommands(host);
	const definitions = new Map<string, Command>(
		Object.entries({
			model: { description: "Select a model", run: model },
			thinking: { description: "Set the thinking level", run: thinking },
			new: {
				description: "Start a new session",
				run: async () => {
					const result = await runtime.newSession();
					if (!result.cancelled) await refreshSwitchedSession();
				},
			},
			resume: { description: "Resume a session", run: resume },
			fork: { description: "Fork before an earlier prompt", run: fork },
			tree: { description: "Navigate the session tree", run: tree },
			compact: {
				description: "Compact context, optionally with instructions",
				run: async (args: string) => {
					try {
						await runtime.compact(args || undefined);
					} catch (error) {
						if (!(error instanceof CompactionUnavailableError)) throw error;
						notices.show(error.message);
					}
				},
			},
			name: { description: "Name the session", run: name },
			session: { description: "Show session statistics", run: session },
			settings: { description: "Open settings", run: settings },
			experimental: { description: "Choose experimental features for new sessions", run: experimental },
			theme: { description: "Select a theme", run: theme },
			login: { description: "Add provider credentials", run: auth.login },
			logout: { description: "Remove stored provider credentials", run: auth.logout },
			hooks: {
				description: "Show loaded hooks and recent faults",
				run: () => notices.hooks(host.hooks(), runtime.claudeHooks),
			},
			reload: { description: "Reload configuration and project resources", run: host.reload },
			copy: { description: "Copy the last assistant answer", run: host.copy },
			hotkeys: {
				description: "Show active keybindings",
				run: () => notices.show(host.context().keybindings.formatHotkeys()),
			},
			help: {
				description: "Show available commands",
				run: () =>
					notices.show(
						list()
							.map(({ name, description }) => `/${name}  ${description ?? ""}`)
							.join("\n"),
					),
			},
			quit: { description: "Quit notagent-lite", run: host.quit },
		}),
	);

	const projectTrust = host.projectTrust;
	if (projectTrust)
		definitions.set("trust", {
			description: "Show or change project trust",
			async run() {
				const session = runtime.sessionManager;
				const choices = await projectTrust.options(session.getCwd());
				const selected = await choose<(typeof choices)[number]>(
					(done) =>
						new ListSelector(host.context(), {
							title: "Project trust",
							subtitle: projectTrust.status(),
							items: choices,
							label: ({ label }) => label,
							onSelect: done,
							onCancel: () => done(),
						}),
					host.signal,
				);
				if (!selected || runtime.sessionManager !== session) return;
				host.signal.throwIfAborted();
				const path = await selected.save();
				try {
					await host.reload();
				} catch (error) {
					notices.show(`Saved project trust for ${path}. Use /reload to retry applying it.`);
					throw error;
				}
				notices.show(`Saved project trust for ${path}. Current decision: ${projectTrust.status()}.`);
			},
		});

	function list(): ChatCommand[] {
		const commands = new Map<string, ChatCommand>();
		for (const [name, { description }] of definitions) commands.set(name, { name, description, source: "builtin" });
		for (const command of runtime.extensionRunner.getRegisteredCommands()) {
			const name = command.invocationName;
			if (!commands.has(name))
				commands.set(name, {
					name,
					source: "extension",
					description: command.description,
					getArgumentCompletions: command.getArgumentCompletions,
				});
		}
		for (const command of getResourceCommands(
			runtime.resourceLoader.getPrompts().prompts,
			runtime.settingsManager.getEnableSkillCommands() ? runtime.resourceLoader.getSkills().skills : [],
		)) {
			if (!commands.has(command.name)) commands.set(command.name, command);
		}
		return [...commands.values()];
	}

	return {
		list,
		dispatch(text: string): Promise<void> | undefined {
			const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
			const definition = match?.[1] ? definitions.get(match[1]) : undefined;
			return definition
				? Promise.resolve()
						.then(() => definition.run(match?.[2]?.trim() ?? ""))
						.finally(host.sync)
				: undefined;
		},
	};
}

function formatCacheRate(percent: number | undefined): string {
	return percent === undefined ? "unavailable" : `${percent.toFixed(1)}%`;
}
