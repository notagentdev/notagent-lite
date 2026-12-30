import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	getCurrentSystemMessage,
	getSystemMessageText,
	getToolStateChanges,
	type ImageContent,
	type Model,
	type SystemMessage,
	type Tool,
} from "@earendil-works/pi-ai";
import { InputQueue, RepeatBreaker } from "../agent/index.ts";
import {
	type ExperimentalSettings,
	experimentalNames,
	isOnByDefault,
	type SettingsManagerContract,
} from "../config/index.ts";
import { createExtensionRuntime, ExtensionRunner } from "../extensions/index.ts";
import { createContextFoldToolDefinition } from "../fold/index.ts";
import { HookDispatcher, type HookEvent, type HookInvocation } from "../hooks/index.ts";
import {
	effectiveThinkingLevel,
	isThinkingLevel,
	keepsSystemMessagesInPlace,
	ModelRegistry,
	VIRTUAL_MODEL_API,
} from "../models/index.ts";
import {
	type BuildSystemPromptOptions,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type ResourceExtensionPaths,
	type ResourceLoader,
} from "../resources/index.ts";
import { type CustomMessage, estimateTokens, type SessionManager } from "../session/index.ts";
import { ChangeRecorder, ShellTaskManager, taskNotification } from "../tools/index.ts";
import { RadiusBilling } from "./billing.ts";
import { ClaudeHooks } from "./claude-hooks.ts";
import { CompactionBackoff } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions, SessionDependencies } from "./create.ts";
import type { RuntimeEvent, SessionEvents } from "./events.ts";
import { foldHost } from "./fold-host.ts";
import { SessionFoldIndex } from "./fold-index.ts";
import { isNotice } from "./input.ts";
import { awaitPolicy } from "./policy.ts";
import { prunableEntries } from "./pruned-outputs.ts";
import { forcedSystemHead, projectSystemMessage } from "./request.ts";
import { RequestProjection } from "./request-projection.ts";
import { fallbackThreadTitle, requestSessionTitle } from "./session-title.ts";
import type { RuntimeState } from "./state.ts";
import { ToolCatalog } from "./tool-catalog.ts";
import { ToolWork } from "./tool-execution.ts";
import type { QueueSnapshot } from "./types.ts";
import { SessionWrites } from "./writes.ts";

/** One for the process, so that sessions in the same repository share its snapshots and notice each other. */
const changeRecorder = new ChangeRecorder();

type Notification = Parameters<ExtensionRunner["emit"]>[0];
type MessageEvent = Extract<RuntimeEvent, { type: "message_start" | "message_end" }>;
type JournaledSystem = ReturnType<SessionManager["getSystemState"]>;

export function userText(message: AgentMessage): string {
	if (message.role !== "user" && message.role !== "custom") return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

export function userImages(message: AgentMessage): ImageContent[] {
	if ((message.role !== "user" && message.role !== "custom") || typeof message.content === "string") return [];
	return message.content.flatMap((part) => (part.type === "image" ? [{ ...part }] : []));
}

export class Generation {
	readonly dependencies: SessionDependencies;
	readonly session: SessionManager;
	readonly extensions: ExtensionRunner;
	readonly settings: SettingsManagerContract;
	readonly resources: ResourceLoader;
	readonly writes = new SessionWrites();
	private pendingManualSessionNames = 0;
	private sessionTitle?: {
		controller: AbortController;
		fallback?: string;
		changed: () => void;
		model: PromiseWithResolvers<Model<string> | undefined>;
	};
	readonly toolWork = new ToolWork();
	readonly shellTasks?: ShellTaskManager;
	sendTaskNotice?: (message: ReturnType<typeof taskNotification>) => Promise<void>;
	readonly events: SessionEvents;
	readonly billing = new RadiusBilling();
	private readonly inventory: ToolCatalog;
	private toolsDirty = false;
	readonly queue: InputQueue;
	pausedQueue = false;
	readonly compactionBackoff = new CompactionBackoff();
	readonly queuedContext = new WeakMap<AgentMessage, AgentMessage>();
	private foldingEnabled: boolean;
	private pendingFolding?: boolean;
	readonly messageIds = new WeakMap<AgentMessage, string>();
	readonly machine: RuntimeState;
	readonly deferred: AgentMessage[] = [];
	readonly nextTurn: AgentMessage[] = [];
	beforeNextRequest?: CustomMessage[];
	readonly hooks?: HookDispatcher;
	/** The hooks in Claude Code format. */
	readonly claude: ClaudeHooks;
	private readonly foldIndex: SessionFoldIndex;
	private readonly requestProjection: RequestProjection;
	private rawProjection?: RequestProjection;
	opaquePayload = false;
	readonly forcedUsage = new Map<string, number>();
	private matchingTools?: { journaled: JournaledSystem["tools"]; configured: readonly Tool[] };
	private replacedPatch?: {
		state: JournaledSystem;
		journaled: JournaledSystem["tools"];
		sections: ReturnType<typeof buildSystemPromptSections>;
		tools: readonly Tool[];
	};
	model?: Model<string>;
	dispatchedModel?: Model<string>;
	thinking: ThinkingLevel = "off";
	runSystemOptions?: BuildSystemPromptOptions;
	/**
	 * The run options of the last run that a prompt started. A drained run (queued follow-ups, task notices) has no
	 * trigger for `before_agent_start`, so it keeps these sections instead of dropping them from the prompt.
	 */
	lastRunSystemOptions?: BuildSystemPromptOptions;
	private promptOptions: BuildSystemPromptOptions;
	private promptSections?: ReturnType<typeof buildSystemPromptSections>;
	private promptSectionsModel?: Model<string>;
	turnNumber = 0;
	acceptActions = false;
	acceptJournalActions = false;
	compaction?: AbortController;
	starting = false;
	registeredProviders = false;
	extensionResourcePaths: ResourceExtensionPaths = {};
	pendingBash: AgentMessage[] = [];
	allowPrunedRecovery = false;
	/** Active features that are off by default; the footer shows them. */
	readonly experimentalFeatureCount: number;
	readonly repeatBreaker?: RepeatBreaker;
	readonly experimental: Readonly<ExperimentalSettings>;
	private readonly options: CreateSessionRuntimeOptions;
	private requestOptionProvider?: string;
	private idlePolicyLifetime = new AbortController();

	constructor(
		session: SessionManager,
		dependencies: SessionDependencies,
		options: CreateSessionRuntimeOptions,
		events: SessionEvents,
		machine: RuntimeState,
	) {
		this.session = session;
		this.foldIndex = new SessionFoldIndex(session);
		this.dependencies = dependencies;
		this.settings = dependencies.settings;
		this.experimental = Object.freeze({ ...(options.experimental ?? this.settings.getExperimentalSettings()) });
		if (this.experimental.repeatBreaker) this.repeatBreaker = new RepeatBreaker();
		this.experimentalFeatureCount = experimentalNames.filter(
			(name) => this.experimental[name] && !isOnByDefault(name),
		).length;
		this.requestProjection = new RequestProjection(this.experimental.unchangedReads);
		this.resources = dependencies.resources;
		this.events = events;
		this.options = options;
		this.machine = machine;
		this.foldingEnabled = options.folding ?? this.settings.getContextFolding();
		this.extensions =
			dependencies.extensions ??
			new ExtensionRunner(
				[],
				createExtensionRuntime(),
				session.getCwd(),
				session,
				new ModelRegistry(dependencies.models),
			);
		if (options.ui) this.extensions.setUIContext(options.ui, options.mode);
		else if (options.mode) this.extensions.setUIContext(undefined, options.mode);
		this.hooks = dependencies.hooks?.length
			? new HookDispatcher({
					hooks: dependencies.hooks,
					backend: dependencies.hookShell ?? dependencies.shell,
					cwd: session.getCwd(),
					sessionId: session.getSessionId(),
					transcriptPath: session.getSessionFile(),
				})
			: undefined;
		this.claude = new ClaudeHooks(this, options.mode);
		this.queue = new InputQueue((change) => {
			if (this.acceptActions) this.events.emit({ type: "queue_changed", change });
		});
		if (options.mode === "tui" || options.mode === "rpc") {
			this.shellTasks = new ShellTaskManager(
				(result) => {
					if (this.sendTaskNotice) this.detach(this.sendTaskNotice(taskNotification(result)));
				},
				() => {
					if (this.acceptActions) this.events.emit({ type: "background_tasks_changed" });
				},
			);
		}
		const { toolOptions } = options;
		const { shellPreview, searchPreview, leanMutations, quietShell, thenRun } = this.experimental;
		const shellEdits = this.settings.getShellEdits();
		this.inventory = new ToolCatalog(this.extensions, session.getCwd(), dependencies.shell, {
			active: options.activeTools,
			defaultTools: (defaults) => this.settings.getDefaultTools(defaults),
			tools: options.customTools,
			builtInOptions: {
				...toolOptions,
				read: { autoResizeImages: this.settings.getImageAutoResize(), ...toolOptions?.read },
				find: { searchPreview, ...toolOptions?.find },
				ls: { searchPreview, ...toolOptions?.ls },
				grep: { searchPreview, ...toolOptions?.grep },
				edit: { leanResult: leanMutations, thenRun, ...toolOptions?.edit },
				write: { leanResult: leanMutations, thenRun, ...toolOptions?.write },
				bash: { shellPreview, quietShell, shellEdits, ...toolOptions?.bash },
				powershell: { shellPreview, quietShell, shellEdits, ...toolOptions?.powershell },
			},
			shellPolicy: {
				tasks: this.shellTasks,
				environment: (dialect) => this.claude.shellEnvironment(dialect),
				// Only a user interface shows the changes; print and JSON runs keep the full speed.
				trackChanges:
					options.mode === "tui" || options.mode === "rpc"
						? async (command, cwd, signal) =>
								this.settings.getShellFileChanges() ? changeRecorder.begin(command, cwd, signal) : undefined
						: undefined,
			},
			wrapTool: (tool) => this.toolWork.wrap(tool),
			fold: createContextFoldToolDefinition(foldHost(this), this.experimental.pruneOutputs),
			folding: this.folding,
		});
		this.promptOptions = this.buildSystemOptions();
		if (options.usesDefaultTools ?? dependencies.usesDefaultTools ?? options.activeTools === undefined)
			this.restoreTools();
		this.restoreSelection();
		this.requestOptionProvider = options.model?.provider ?? this.model?.provider;
	}

	get catalog(): ToolCatalog {
		this.refreshTools();
		return this.inventory;
	}

	get requestSystemOptions(): BuildSystemPromptOptions {
		const base = this.systemOptions;
		const run = this.runSystemOptions;
		if (!run) return base;
		return {
			...run,
			// The model may have changed since the run options were built.
			model: base.model,
			selectedTools: base.selectedTools,
			hiddenTools: base.hiddenTools,
			toolSnippets: { ...base.toolSnippets, ...run.toolSnippets },
			toolGuidelines: { ...base.toolGuidelines, ...run.toolGuidelines },
		};
	}

	systemSnapshot(): SystemMessage {
		const head = this.session.getSystemState().head();
		const patch = this.promptPatch()?.message;
		return (patch && getCurrentSystemMessage([head, patch])) ?? head;
	}

	checkpointSystem(): SystemMessage {
		const system = this.systemSnapshot();
		const hidden = this.catalog.hiddenNames;
		const forced = this.runSystemOptions?.forceSystemPrompt;
		return forced === undefined
			? projectSystemMessage(system, hidden)
			: forcedSystemHead(forced, system.toolsAdded ?? [], system.timestamp, hidden);
	}

	get requestSystemPrompt(): string {
		return this.runSystemOptions?.forceSystemPrompt ?? getSystemMessageText(this.systemSnapshot());
	}

	requestView() {
		if (this.opaquePayload) {
			this.rawProjection ??= new RequestProjection();
			return this.rawProjection.update(this.project(), this.catalog.hiddenNames);
		}
		const prune =
			this.folding &&
			this.experimental.pruneOutputs &&
			this.catalog.canRestoreOutputs &&
			!this.extensions.hasHandlers("before_provider_request") &&
			!this.extensions.hasHandlers("context") &&
			!this.extensions.hasHandlers("context_with_system");
		return this.requestProjection.update(
			this.project(),
			this.catalog.hiddenNames,
			prune ? () => prunableEntries(this.foldAnalysis()) : undefined,
		);
	}

	forcedHead(): SystemMessage | undefined {
		const forced = this.runSystemOptions?.forceSystemPrompt;
		if (forced === undefined) return undefined;
		const { tools, timestamp } = this.session.getSystemState();
		return forcedSystemHead(forced, tools.values(), timestamp ?? Date.now(), this.catalog.hiddenNames);
	}

	promptPatch() {
		const state = this.session.getSystemState();
		const sections = this.configuredSections();
		const tools = this.inventory.declarations;
		const journaled = state.tools;
		const baseline = this.replacedPatch?.state === state ? this.replacedPatch : undefined;
		const patch = diffSystemPromptSections(baseline?.sections ?? state.sections, sections);
		const changes = this.toolChanges(journaled, tools, baseline?.journaled === journaled ? baseline : undefined);
		if (!patch && !changes) return undefined;
		const message: SystemMessage = {
			role: "system",
			content: "",
			...(patch ? { sections: patch } : {}),
			...(changes?.toolsAdded.length ? { toolsAdded: changes.toolsAdded } : {}),
			...(changes?.toolsRemoved.length ? { toolsRemoved: changes.toolsRemoved } : {}),
			timestamp: Date.now(),
		};
		return { message, sections, tools };
	}

	private configuredSections() {
		const options = this.requestSystemOptions;
		// Hooks can edit their run options between turns. Base options change through rebuildSystem.
		if (this.runSystemOptions) return buildSystemPromptSections(options);
		if (this.promptSectionsModel !== this.model) {
			this.promptSections = undefined;
			this.promptSectionsModel = this.model;
		}
		this.promptSections ??= buildSystemPromptSections(options);
		return this.promptSections;
	}

	private toolChanges(
		journaled: JournaledSystem["tools"],
		configured: readonly Tool[],
		baseline: typeof this.replacedPatch,
	) {
		if (baseline) {
			if (baseline.tools === configured) return undefined;
			const changes = getToolStateChanges(baseline.tools, configured);
			if (!changes.toolsAdded.length && !changes.toolsRemoved.length) {
				baseline.tools = configured;
				return undefined;
			}
		}
		if (this.matchingTools?.journaled === journaled && this.matchingTools.configured === configured) return undefined;
		const changes = getToolStateChanges([...journaled.values()], configured);
		if (changes.toolsAdded.length || changes.toolsRemoved.length) return changes;
		this.matchingTools = { journaled, configured };
		return undefined;
	}

	async commitPromptPatch(plan: NonNullable<ReturnType<Generation["promptPatch"]>>, signal: AbortSignal) {
		const hasHandlers = this.extensions.hasHandlers("message_end");
		const candidate = hasHandlers ? structuredClone(plan.message) : plan.message;
		const finalized = hasHandlers ? await this.finalize(candidate, signal) : candidate;
		signal.throwIfAborted();
		const message = await this.appendFinalized(finalized);
		const state = this.session.getSystemState();
		// Keep the configured baseline separate from the journaled result so an unchanged
		// configuration cannot immediately undo a replacement on the next preparation.
		if (
			this.replacedPatch?.state === state ||
			finalized !== candidate ||
			(hasHandlers && JSON.stringify(finalized) !== JSON.stringify(plan.message))
		) {
			this.replacedPatch = { state, journaled: state.tools, sections: plan.sections, tools: plan.tools };
		} else {
			// Verify the committed pair once, so that the next preparation compares no declaration.
			this.toolChanges(state.tools, plan.tools, undefined);
		}
		return message;
	}

	/** The base prompt options with the selected model, so a model switch sends only a patch of the `model` section. */
	get systemOptions(): BuildSystemPromptOptions {
		this.refreshTools();
		const model = this.model && { id: this.model.id, name: this.model.name, provider: this.model.provider };
		return { ...this.promptOptions, model };
	}

	async prepareModelRequests(signal: AbortSignal): Promise<void> {
		await awaitPolicy(() => this.extensions.prepareModelRequests(), signal);
		this.catalog.finishRestoration();
	}

	markToolsDirty(): void {
		this.toolsDirty = true;
	}

	private refreshTools(): void {
		if (!this.toolsDirty) return;
		this.toolsDirty = false;
		this.inventory.refresh();
		this.rebuildSystem();
	}

	requestOptions(model: Model<string>) {
		const { apiKey, headers, env, baseUrl, ...shared } = this.options.streamOptions ?? {};
		const auth = model.provider === this.requestOptionProvider ? { apiKey, headers, env, baseUrl } : {};
		return { ...shared, ...auth };
	}

	summaryStreamOptions(model: Model<string>) {
		const { apiKey, headers, env, baseUrl, onPayload, transformHeaders, onProviderStreamEvent, onResponse } =
			this.requestOptions(model);
		return { apiKey, headers, env, baseUrl, onPayload, transformHeaders, onProviderStreamEvent, onResponse };
	}

	get signal(): AbortSignal | undefined {
		return this.machine.signal;
	}
	get models() {
		return this.dependencies.models;
	}
	get cwd() {
		return this.session.getCwd();
	}

	get sessionTitlePreview(): string | undefined {
		return this.sessionTitle?.fallback;
	}

	startSessionTitle(message: string, changed: () => void): void {
		const { model } = this;
		const text = message.trim();
		if (
			!model ||
			!text ||
			text.startsWith("/") ||
			text.startsWith("!") ||
			this.sessionTitle ||
			this.pendingManualSessionNames > 0 ||
			this.session.getSessionName() ||
			!this.settings.getAutoSessionName()
		)
			return;

		const controller = new AbortController();
		const request = {
			controller,
			fallback: fallbackThreadTitle(text),
			changed,
			model: Promise.withResolvers<Model<string> | undefined>(),
		};
		const physical = model.api === VIRTUAL_MODEL_API ? this.dispatchedModel : model;
		if (physical) request.model.resolve(physical);
		this.sessionTitle = request;
		this.titlePreviewChanged(request.changed);
		const { signal } = controller;
		const complete = async () => {
			let title: string | undefined;
			try {
				const selected = await request.model.promise;
				if (selected && !signal.aborted) title = await requestSessionTitle(this, selected, text, signal);
			} catch {
				// The first user message is the title when the hidden request fails.
				title = request.fallback;
			}
			const name = title ?? request.fallback;
			if (name && !signal.aborted) await this.setSessionName(name, signal);
		};
		this.detach(
			complete().finally(() => {
				if (this.sessionTitle !== request) return;
				this.sessionTitle = undefined;
				this.titlePreviewChanged(request.changed);
			}),
		);
	}

	cancelSessionTitle(): void {
		const request = this.sessionTitle;
		if (!request) return;
		this.sessionTitle = undefined;
		request.controller.abort();
		request.model.resolve(undefined);
		this.titlePreviewChanged(request.changed);
	}

	setDispatchedModel(model: Model<string> | undefined): void {
		this.dispatchedModel = model;
		// A virtual model's router may update shared state. Reuse the route chosen by the conversation.
		this.sessionTitle?.model.resolve(model);
	}

	private titlePreviewChanged(changed: () => void): void {
		try {
			changed();
		} catch (error) {
			this.events.emit({ type: "observer_error", error });
		}
	}

	setSessionName(name: string, automatic?: AbortSignal): Promise<void> {
		if (!automatic) {
			this.pendingManualSessionNames++;
			this.cancelSessionTitle();
		}
		const write = this.writes.run(async () => {
			const previous = this.session.getSessionName();
			if (automatic && (automatic.aborted || previous || !this.settings.getAutoSessionName())) return;
			await this.session.appendSessionInfo(name.trim());
			const nameAfter = this.session.getSessionName();
			if (previous !== nameAfter) this.notify({ type: "session_info_changed", name: nameAfter });
		});
		return automatic
			? write
			: write.finally(() => {
					this.pendingManualSessionNames--;
				});
	}

	restoreTools(): void {
		const state = this.session.getSystemState();
		if (state.timestamp === undefined) return;
		const history = this.session
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
		const mentioned = new Set(
			history.flatMap((message) =>
				[...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])].map(({ name }) => name),
			),
		);
		// Tools registered since the recorded loadout keep their default activation.
		const catalog = this.catalog;
		catalog.restoreActive(
			[...state.tools.keys()],
			mentioned,
			this.dependencies.defaultToolModifiers,
			this.dependencies.excludeRestoredTool,
		);
		this.rebuildSystem();
	}

	restoreSelection(): void {
		const branch = this.session.getBranch();
		const selection = branch.findLast((entry) => entry.type === "model_change");
		const stored = branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel;
		const branchModel = selection && this.models.getModel(selection.provider, selection.modelId);
		const initial = this.options.model;
		const provider = initial?.provider ?? this.settings.getDefaultProvider();
		const id = initial?.id ?? this.settings.getDefaultModel();
		const model = branchModel ?? (provider && id ? this.models.getModel(provider, id) : undefined);
		const thinkingLevel = stored !== undefined && isThinkingLevel(stored) ? stored : undefined;
		const sessionModel = selection ? { provider: selection.provider, id: selection.modelId } : model;
		const isStartModel = model && initial?.provider === model.provider && initial.id === model.id;
		this.model = model;
		this.thinking = effectiveThinkingLevel(model, {
			explicit: isStartModel && thinkingLevel === undefined ? this.options.thinkingLevel : undefined,
			session: sessionModel && { model: sessionModel, thinkingLevel },
			saved: this.settings.getAllModelThinkingLevels(),
			defaultLevel: this.settings.getDefaultThinkingLevel(),
		});
	}

	get folding(): boolean {
		return this.foldingEnabled;
	}

	get requestedFolding(): boolean {
		return this.pendingFolding ?? this.folding;
	}

	requestFolding(enabled: boolean): void {
		this.pendingFolding = enabled;
		if (this.machine.phase === "idle") this.applyPendingFolding();
	}

	applyPendingFolding(): void {
		const enabled = this.pendingFolding;
		this.pendingFolding = undefined;
		if (enabled === undefined || enabled === this.folding) return;
		this.foldingEnabled = enabled;
		this.inventory.setFolding(enabled);
		this.rebuildSystem();
	}

	foldAnalysis(model = this.dispatchedModel ?? this.model) {
		this.syncFoldSystem(model);
		return this.foldIndex.analysis();
	}

	private syncFoldSystem(model = this.dispatchedModel ?? this.model): void {
		const forced = this.forcedHead();
		this.foldIndex.setSystemProjection(
			this.catalog.hiddenNames,
			keepsSystemMessagesInPlace(model),
			forced ? estimateTokens(forced) : undefined,
		);
	}

	foldReplacements() {
		this.syncFoldSystem();
		return this.folding ? this.foldIndex.replacements() : [];
	}

	project() {
		this.syncFoldSystem();
		return this.folding ? this.foldIndex.project() : this.foldIndex.unfolded();
	}

	private buildSystemOptions(): BuildSystemPromptOptions {
		return {
			cwd: this.cwd,
			compactPrompt: this.experimental.compactPrompt,
			customPrompt: this.resources.getSystemPrompt(),
			appendSystemPrompt: this.resources.getAppendSystemPrompt().join("\n\n"),
			contextFiles: this.resources.getContextFiles(),
			skills: this.resources.getSkills().skills.slice(),
			selectedTools: [...this.catalog.active],
			hiddenTools: [...this.catalog.hidden],
			toolSnippets: this.catalog.snippets,
			toolGuidelines: this.catalog.guidelines,
		};
	}

	rebuildSystem(): void {
		this.promptOptions = this.buildSystemOptions();
		this.promptSections = undefined;
	}

	queueInputs(items: readonly { kind: "steer" | "followUp"; message: AgentMessage }[]): QueueSnapshot {
		const result: QueueSnapshot = { steering: [], followUp: [] };
		for (const { kind, message } of items) {
			if (isNotice(message)) continue;
			result[kind === "steer" ? "steering" : "followUp"].push({ text: userText(message), images: userImages(message) });
		}
		return result;
	}

	async hook<E extends HookEvent>(invocation: HookInvocation<E> & { event: E }, signal?: AbortSignal) {
		if (this.claude.disabled) return undefined;
		const result = await this.hooks?.dispatch<E>(invocation, signal);
		for (const diagnostic of result?.diagnostics ?? []) this.events.emit({ type: "hook_diagnostic", diagnostic });
		return result;
	}

	observeHook(invocation: HookInvocation, signal?: AbortSignal): void {
		if (this.hooks && !this.claude.disabled) this.detach(this.hook(structuredClone(invocation), signal));
	}

	detach(promise: Promise<unknown>): void {
		void promise.catch((error: unknown) => this.events.emit({ type: "observer_error", error }));
	}

	notifyExtension(event: Notification): void {
		if (this.extensions.hasHandlers(event.type)) this.detach(this.extensions.emit(event));
	}

	notify(event: RuntimeEvent & Notification): void {
		this.events.emit(event);
		this.notifyExtension(event);
	}

	announceEntry(id: string): void {
		const entry = this.session.getEntry(id);
		if (!entry) throw new Error(`Committed entry ${id} is unavailable`);
		this.events.emit({ type: "entry_appended", entry });
	}

	cancelIdlePolicies(): void {
		this.idlePolicyLifetime.abort();
		this.idlePolicyLifetime = new AbortController();
	}

	async finalize(message: AgentMessage, policySignal: AbortSignal): Promise<AgentMessage> {
		const replacement = this.extensions.hasHandlers("message_end")
			? await awaitPolicy(() => this.extensions.emitMessageEnd({ type: "message_end", message }), policySignal).catch(
					(error: unknown) => {
						if (!policySignal.aborted) throw error;
					},
				)
			: undefined;
		if (!replacement) return message;
		if (
			message.role === "toolResult" &&
			(replacement.role !== "toolResult" ||
				replacement.toolCallId !== message.toolCallId ||
				replacement.toolName !== message.toolName)
		)
			throw new Error("Message replacement changed tool result identity");
		return replacement;
	}

	publishMessage(event: MessageEvent): void {
		if (event.type === "message_end" && !("uncommitted" in event)) this.claude.messageCompleted(event.message);
		this.events.emit(event);
	}

	commit(
		message: AgentMessage,
		options: { signal?: AbortSignal; announce?: boolean; recover?: boolean } = {},
	): Promise<AgentMessage> {
		const policySignal = options.signal ?? this.signal ?? this.idlePolicyLifetime.signal;
		return this.writes.run(async () => {
			if (options.recover) await this.recoverInterruptedToolsWithinWriter(options.signal);
			return this.commitWithinWriter(message, { ...options, policySignal });
		});
	}

	async commitWithinWriter(
		message: AgentMessage,
		options: { signal?: AbortSignal; announce?: boolean; policySignal?: AbortSignal },
	): Promise<AgentMessage> {
		options.signal?.throwIfAborted();
		if (options.announce) this.notify({ type: "message_start", message: structuredClone(message) });
		try {
			const finalized = await this.finalize(
				message,
				options.policySignal ?? options.signal ?? this.signal ?? this.idlePolicyLifetime.signal,
			);
			options.signal?.throwIfAborted();
			const committed = await this.appendFinalized(finalized);
			if (options.announce) this.publishMessage({ type: "message_end", message: committed });
			return committed;
		} catch (error) {
			if (options.announce) this.publishMessage({ type: "message_end", message, uncommitted: true });
			throw error;
		}
	}

	recoverInterruptedTools(signal?: AbortSignal, options?: { activeOnly: boolean }): Promise<void> {
		return this.writes.run(() => this.recoverInterruptedToolsWithinWriter(signal, options));
	}

	async recoverInterruptedToolsWithinWriter(signal?: AbortSignal, options?: { activeOnly: boolean }): Promise<void> {
		for (const { toolCall } of this.session.pendingToolCalls(options)) {
			await this.commitWithinWriter(
				{
					role: "toolResult",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					content: [{ type: "text", text: "Tool call was interrupted before its result was recorded." }],
					isError: true,
					timestamp: Date.now(),
				},
				{ signal, announce: true },
			);
		}
	}

	async appendFinalized(message: AgentMessage): Promise<AgentMessage> {
		if (message.role === "branchSummary" || message.role === "compactionSummary")
			throw new Error("Summary messages must be committed as checkpoint entries");
		const id =
			message.role === "custom"
				? await this.session.appendCustomMessageEntry(
						message.customType,
						message.content,
						message.display,
						message.details,
					)
				: await this.session.appendMessage(message);
		const entry = this.session.getEntry(id);
		if (!entry) throw new Error(`Committed message ${id} is unavailable`);
		if (entry.type !== "message" && entry.type !== "custom_message")
			throw new Error("Journal did not commit a message");
		const committed =
			entry.type === "message"
				? entry.message
				: Object.freeze({
						role: "custom" as const,
						customType: entry.customType,
						content: entry.content,
						display: entry.display,
						details: entry.details,
						timestamp: Date.parse(entry.timestamp),
					});
		if (committed.role === "user") this.repeatBreaker?.reset();
		this.messageIds.set(committed, id);
		return committed;
	}
}
