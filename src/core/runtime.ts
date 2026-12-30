import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { RunOutcome } from "../agent/index.ts";
import type { AgentSettledEvent, ExtensionMode, SessionStartEvent } from "../extensions/index.ts";
import { recoverClaudeHooks } from "../hooks/index.ts";
import { cycleModel, effectiveThinkingLevel, getSupportedThinkingLevels, VIRTUAL_MODEL_API } from "../models/index.ts";
import type { SessionManager } from "../session/index.ts";
import { runCompaction } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions } from "./create.ts";
import { type RuntimeEvent, SessionEvents } from "./events.ts";
import { bindExtensionActions } from "./extension-bindings.ts";
import { measureContext } from "./fold-host.ts";
import { Generation } from "./generation.ts";
import { isNotice, PromptInput, type PromptPreflight } from "./input.ts";
import { awaitPolicy, ExtensionPolicyTimeout } from "./policy.ts";
import { runPromptLoop } from "./prompt-run.ts";
import { discoverResources } from "./resources.ts";
import { sessionExperiments } from "./session-experiments.ts";
import { SessionOperations } from "./session-ops.ts";
import { RuntimeState } from "./state.ts";
import { contextUsage, sessionStats } from "./stats.ts";
import type { BashResult, ExtensionBindings, ModelCycleResult, ModelMutationOptions } from "./types.ts";
import { type UserShellOptions, userShell } from "./user-shell.ts";

import { prepareWorkspace } from "./workspace.ts";

type ReplacementReason = Exclude<SessionStartEvent["reason"], "startup">;

export class SessionRuntime {
	private readonly machine = new RuntimeState(() => this.generation.applyPendingFolding());
	private readonly events = new SessionEvents();
	private readonly options: CreateSessionRuntimeOptions;
	private mode?: ExtensionMode;
	private readonly lifecycle = new SessionOperations(this);
	private readonly input: PromptInput;
	private generation: Generation;
	private replacement?: { controller: AbortController; settlement: PromiseWithResolvers<void> };
	private disposed = false;
	private disposal?: Promise<void>;
	private initialization?: Promise<void>;
	private initialActiveTools?: string[];
	private shell?: { controller: AbortController; completion: Promise<BashResult> };
	private bindings?: ExtensionBindings;
	private scope: NonNullable<CreateSessionRuntimeOptions["scopedModels"]>;

	constructor(options: CreateSessionRuntimeOptions, listener?: (event: RuntimeEvent) => unknown) {
		this.options = options;
		this.mode = options.mode;
		this.input = new PromptInput(
			{
				current: () => this.generation,
				checkActive: () => this.checkActive(),
				isIdle: () => this.isIdle,
				run: (work) => this.runPrompt(work),
				drain: (generation) => this.drain(generation),
				beforePrompt: async (generation, signal) => {
					await this.shell?.completion;
					await generation.recoverInterruptedTools(signal);
					await this.flushBash(generation, signal);
					generation.claude.cancelIdleNotice();
					await generation.claude.ready(signal);
				},
			},
			options,
		);
		this.scope = [...(options.scopedModels ?? [])];
		if (listener) this.events.subscribe(listener);
		this.generation = new Generation(options.session, options, options, this.events, this.machine);
	}

	private bind(generation: Generation, sharesModels = false): void {
		generation.extensions.onError((error) => this.events.emit({ type: "extension_error", error }));
		generation.sendTaskNotice = (message) =>
			this.whenReady(generation, () =>
				this.sendCustomMessage(message, { deliverAs: "followUp", triggerTurn: true, onlyIfIdle: true }),
			);
		generation.claude.wake = (message) =>
			this.whenReady(generation, () => this.sendCustomMessage(message, { triggerTurn: true }));
		bindExtensionActions(this, generation, sharesModels);
		if (this.bindings) this.bindMode(generation, this.bindings);
	}

	private bindMode(generation: Generation, bindings: ExtensionBindings): void {
		generation.extensions.setExecutionScope(bindings.runExtension);
		if (bindings.uiContext || bindings.mode) generation.extensions.setUIContext(bindings.uiContext, bindings.mode);
		if (bindings.commandContextActions) generation.extensions.bindCommandContext(bindings.commandContextActions);
		if (bindings.onError) generation.extensions.onError(bindings.onError);
	}

	bindExtensions(bindings: ExtensionBindings): void {
		this.bindings = bindings;
		this.bindMode(this.generation, bindings);
	}

	initialize(): Promise<void> {
		if (!this.initialization) this.mode ??= this.bindings?.mode;
		this.initialization ??= this.exclusive(async (signal) => {
			const { session, extensions } = this.generation;
			const workspace = await prepareWorkspace(
				{ ...this.options, extensions },
				session.getCwd(),
				this.options.toolOptions,
				(event) => this.events.emit(event),
				signal,
			);
			const initialEntries = session.getEntryCount();
			const startSource = this.options.startSource ?? (initialEntries ? "resume" : "new");
			const experimental = await sessionExperiments(
				session,
				workspace.settings,
				startSource === "resume",
				this.options.experimental,
			);
			this.generation = new Generation(
				session,
				workspace,
				{
					...this.options,
					experimental,
					mode: this.mode,
					toolOptions: workspace.toolOptions,
					activeTools: this.initialActiveTools ?? this.options.activeTools,
				},
				this.events,
				this.machine,
			);
			this.bind(this.generation);
			this.generation.acceptActions = true;
			this.generation.acceptJournalActions = true;
			await this.sessionStarted(
				this.generation,
				signal,
				"startup",
				undefined,
				session.getEntryCount() - initialEntries,
			);
		}).catch((error: unknown) => {
			this.generation.acceptActions = false;
			this.generation.acceptJournalActions = false;
			this.generation.extensions.invalidate();
			throw error;
		});
		return this.initialization;
	}

	private async sessionStarted(
		generation: Generation,
		signal: AbortSignal,
		reason: SessionStartEvent["reason"],
		previousSessionFile?: string,
		featureEntries = 0,
	) {
		const recovery = generation.session.getTailRecovery();
		if (recovery && reason !== "reload") this.events.emit({ type: "session_recovered", recovery });
		generation.starting = true;
		try {
			await this.bindings?.beforeSessionStart?.();
			await awaitPolicy(
				() => generation.extensions.emit({ type: "session_start", reason, previousSessionFile }),
				signal,
				{ finishAfterAbort: reason !== "startup" },
			);
			await generation.writes.flush();
		} finally {
			generation.starting = false;
		}
		generation.extensions.reportUnhandledMcpServers();
		if (!signal.aborted)
			generation.extensionResourcePaths = await discoverResources(
				generation,
				reason === "reload" ? "reload" : "startup",
				signal,
			);
		for (const diagnostic of generation.resources.getDiagnostics())
			this.events.emit({ type: "resource_diagnostic", diagnostic });
		const source =
			reason === "startup"
				? (this.options.startSource ?? (generation.session.getEntryCount() > featureEntries ? "resume" : "new"))
				: reason;
		generation.observeHook({ event: "SessionStart", source });
		if (reason === "reload") return;
		const launch = reason === "startup";
		// Claude Code calls a new session after the launch "clear".
		const claudeSource = source === "new" ? (launch ? "startup" : "clear") : source;
		generation.claude.start(claudeSource, launch, launch ? this.options.setup : undefined);
	}

	get phase() {
		return this.machine.phase;
	}
	get runId() {
		return this.machine.runId;
	}
	get isIdle() {
		return this.phase === "idle" && !this.shell && !this.replacement;
	}
	get isStreaming() {
		return this.phase !== "idle" && this.replacement === undefined;
	}
	get isCompacting() {
		return this.phase === "compacting";
	}
	get isRetrying() {
		return this.phase === "retry-wait";
	}
	get isBashRunning() {
		return this.shell !== undefined;
	}
	get backgroundShells(): number {
		return this.generation.shellTasks?.runningCount ?? 0;
	}
	detachForegroundShells(): boolean {
		if (this.disposed || this.replacement) return false;
		return this.generation.shellTasks?.detachForeground() ?? false;
	}
	get hasPendingBashMessages() {
		return this.generation.pendingBash.length > 0;
	}
	get model() {
		return this.generation.model;
	}
	get creditPool() {
		return this.generation.billing.pool(this.model);
	}
	get thinkingLevel() {
		return this.generation.thinking;
	}
	get modelRuntime() {
		return this.generation.models;
	}
	get experimentalOverride() {
		return this.options.experimental;
	}
	get experimentalFeatureCount() {
		return this.generation.experimentalFeatureCount;
	}

	get settingsManager() {
		return this.generation.settings;
	}
	get extensionResourcePaths() {
		return structuredClone(this.generation.extensionResourcePaths);
	}
	get resourceLoader() {
		return this.generation.resources;
	}
	get sessionManager() {
		return this.generation.session;
	}
	get extensionRunner() {
		return this.generation.extensions;
	}
	get sessionId() {
		return this.sessionManager.getSessionId();
	}
	get sessionFile() {
		return this.sessionManager.getSessionFile();
	}
	get sessionName() {
		return this.sessionManager.getSessionName();
	}
	get systemPrompt() {
		return this.generation.requestSystemPrompt;
	}
	get scopedModels() {
		return this.scope;
	}
	setScopedModels(models: CreateSessionRuntimeOptions["scopedModels"]): void {
		this.scope = [...(models ?? [])];
	}
	get projectTrusted() {
		return this.generation.dependencies.projectTrusted ?? false;
	}
	get messages() {
		return this.generation.project().messages.slice();
	}
	get pendingMessageCount() {
		return this.generation.queue.pendingCount;
	}
	get promptTemplates() {
		return this.resourceLoader.getPrompts().prompts.slice();
	}
	get contextFoldingEnabled() {
		return this.generation.requestedFolding;
	}
	get autoCompactionEnabled() {
		return this.settingsManager.getCompactionEnabled();
	}
	get autoRetryEnabled() {
		return this.settingsManager.getRetryEnabled();
	}
	get steeringMode() {
		return this.settingsManager.getSteeringMode();
	}
	get followUpMode() {
		return this.settingsManager.getFollowUpMode();
	}

	subscribe(listener: (event: RuntimeEvent) => unknown) {
		return this.events.subscribe(listener);
	}
	setContextFoldingEnabled(enabled: boolean): void {
		this.checkActive();
		this.settingsManager.setContextFolding(enabled);
		this.generation.requestFolding(this.settingsManager.getContextFolding());
	}

	setAutoCompactionEnabled(enabled: boolean) {
		this.settingsManager.setCompactionEnabled(enabled);
	}
	setAutoRetryEnabled(enabled: boolean) {
		this.settingsManager.setRetryEnabled(enabled);
	}
	setSteeringMode(mode: "all" | "one-at-a-time") {
		this.settingsManager.setSteeringMode(mode);
	}
	setFollowUpMode(mode: "all" | "one-at-a-time") {
		this.settingsManager.setFollowUpMode(mode);
	}
	hasExtensionHandlers(eventType: string) {
		return this.extensionRunner.hasHandlers(eventType);
	}
	getActiveTools() {
		return this.generation.catalog.active.slice();
	}
	getActiveToolNames() {
		return this.getActiveTools();
	}
	getCallableToolNames() {
		return this.generation.catalog.callable.map(({ name }) => name);
	}
	getAllTools() {
		return this.generation.catalog.getAll();
	}
	getToolDefinition(name: string) {
		return this.generation.catalog.getDefinition(name);
	}
	setActiveTools(names: readonly string[]) {
		if (!this.initialization) this.initialActiveTools = [...names];
		if (this.generation.catalog.setActive(names)) this.generation.rebuildSystem();
	}
	setActiveToolsByName(names: string[]) {
		this.setActiveTools(names);
	}
	getSteeringMessages() {
		return this.getQueueSnapshot().steering.map(({ text }) => text);
	}
	getFollowUpMessages() {
		return this.getQueueSnapshot().followUp.map(({ text }) => text);
	}
	getQueueSnapshot() {
		const generation = this.generation;
		return generation.queueInputs(generation.queue.snapshot());
	}
	clearQueue() {
		const generation = this.generation;
		generation.pausedQueue = false;
		return generation.queueInputs(generation.queue.clear(isNotice));
	}
	getContextUsage() {
		const generation = this.generation;
		return generation.model ? contextUsage(measureContext(generation), generation.model.contextWindow) : undefined;
	}
	getSessionStats() {
		return sessionStats(this.sessionManager, this.getContextUsage());
	}

	async waitForIdle(): Promise<void> {
		while (!this.isIdle) {
			await Promise.allSettled([this.machine.wait(), this.shell?.completion, this.replacement?.settlement.promise]);
		}
	}

	abort(): Promise<void> {
		this.replacement?.controller.abort();
		this.input.abortCommands();
		this.generation.cancelIdlePolicies();
		this.machine.cancel();
		this.abortBash();
		return this.waitForIdle();
	}

	abortBash() {
		this.shell?.controller.abort();
	}
	/** Cancel compaction only. A prompt awaiting preflight compaction stays queued for the next prompt or clearQueue(). */
	abortCompaction() {
		this.generation.compaction?.abort();
	}
	abortBranchSummary() {
		if (this.isCompacting && !this.generation.compaction) this.machine.cancel();
	}
	abortRetry() {
		if (this.isRetrying) this.machine.cancel();
	}

	private checkActive(): void {
		if (this.disposed || this.replacement) throw new Error("Session is unavailable during replacement or shutdown");
	}

	prompt = (...args: Parameters<PromptInput["prompt"]>) => this.input.prompt(...args);

	steer = (...args: Parameters<PromptInput["steer"]>) => this.input.steer(...args);

	followUp = (...args: Parameters<PromptInput["followUp"]>) => this.input.followUp(...args);

	sendCustomMessage = (...args: Parameters<PromptInput["sendCustomMessage"]>) => this.input.sendCustomMessage(...args);

	sendUserMessage = (...args: Parameters<PromptInput["sendUserMessage"]>) => this.input.sendUserMessage(...args);

	private drain(generation: Generation): boolean {
		if (
			generation === this.generation &&
			generation.acceptActions &&
			!this.disposed &&
			!this.replacement &&
			this.phase === "idle" &&
			!generation.pausedQueue &&
			generation.queue.pendingCount
		) {
			generation.detach(this.runPrompt(this.input.drainPreflight, true));
			return true;
		}
		return false;
	}

	private runPrompt(preflight: PromptPreflight, draining = false): Promise<void> {
		const generation = this.generation;
		let outcome: RunOutcome | undefined;
		let started = false;
		let shellFlushed = false;
		return this.machine.run(
			async (signal) => {
				try {
					signal.throwIfAborted();
					const initial = await preflight(generation, signal);
					if (!initial || signal.aborted) return;
					generation.pausedQueue = false;
					this.machine.move("running");
					started = true;
					generation.beforeNextRequest = [];
					this.input.cancelIdleOffer(generation);
					outcome = await runPromptLoop(generation, this.options, initial, signal, draining);
					if (outcome.status === "failed") throw outcome.error;
				} catch (error) {
					if (!signal.aborted) {
						outcome = { status: "failed", error, messages: outcome?.messages ?? [] };
						throw error;
					}
				} finally {
					generation.runSystemOptions = undefined;
					generation.setDispatchedModel(undefined);
					generation.beforeNextRequest = undefined;
					await this.flushBash(generation);
					shellFlushed = true;
				}
			},
			(aborted) => {
				const interrupted = aborted || outcome?.status === "aborted";
				if (started) this.observeStop(generation, interrupted, outcome);
				if (!this.disposed) generation.claude.settled(started && interrupted, outcome);
				const event: AgentSettledEvent = {
					type: "agent_settled",
					aborted: interrupted,
					outcome: interrupted
						? "aborted"
						: outcome?.status === "failed" || outcome?.status === "error"
							? "error"
							: "completed",
				};
				if (interrupted) this.input.cancelIdleOffer(generation);
				if (!interrupted && shellFlushed && outcome?.status !== "failed" && this.drain(generation)) return;
				generation.events.emit({ type: event.type, aborted: event.aborted });
				generation.notifyExtension(event);
				this.input.retryIdleOffer(generation, !draining || outcome?.status === "completed");
			},
		);
	}

	private observeStop(generation: Generation, aborted: boolean, outcome: RunOutcome | undefined): void {
		const event = aborted
			? "Interrupt"
			: outcome?.status === "failed" || outcome?.status === "error"
				? "StopFailure"
				: "Stop";
		generation.observeHook({ event });
		if (event !== "Stop")
			generation.observeHook({
				event: "Notification",
				notification_type: "idle_prompt",
				message: event === "Interrupt" ? "The turn was interrupted." : "The turn ended with an error.",
			});
	}

	executeUserShell(input: string, onChunk?: (chunk: string) => void): Promise<BashResult> {
		if (!input.startsWith("!")) throw new Error("A user shell command must start with !");
		const excludeFromContext = input.startsWith("!!");
		return this.executeBash(input.slice(excludeFromContext ? 2 : 1).trimStart(), onChunk, { excludeFromContext });
	}

	executeBash(command: string, onChunk?: (chunk: string) => void, options: UserShellOptions = {}): Promise<BashResult> {
		this.checkActive();
		if (this.shell) throw new Error("A user shell command is already running");
		const generation = this.generation;
		const controller = new AbortController();
		const completion = Promise.resolve()
			.then(() => userShell(generation, command, controller.signal, options, onChunk))
			.then(async (result) => {
				await this.recordBashResult(command, result, options);
				return result;
			})
			.finally(() => {
				this.shell = undefined;
				this.input.retryIdleOffer(generation);
			});
		this.shell = { controller, completion };
		return completion;
	}

	async recordBashResult(command: string, result: BashResult, options?: UserShellOptions): Promise<void> {
		const generation = this.generation;
		const message: AgentMessage = {
			...result,
			role: "bashExecution",
			command,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
		if (this.phase !== "idle") generation.pendingBash.push(message);
		else await generation.commit(message, { announce: true, recover: true });
	}

	private async flushBash(generation: Generation, signal?: AbortSignal) {
		while (generation.pendingBash.length) {
			const message = generation.pendingBash[0];
			if (!message) break;
			await generation.commit(message, { signal, announce: true });
			generation.pendingBash.shift();
		}
	}

	/** The hooks in Claude Code format that are active now, with those of invoked skills. */
	get claudeHooks() {
		return this.generation.claude.hooks;
	}

	/** Whether `disableAllHooks` turns off the hooks of every format. */
	get hooksDisabled(): boolean {
		return this.generation.claude.disabled;
	}

	/** Waits for the SessionStart hooks. Returns the first prompt when one supplied it. */
	async sessionReady(signal?: AbortSignal): Promise<string | undefined> {
		const { claude } = this.generation;
		await claude.ready(signal);
		return claude.initialUserMessage;
	}

	/** The user typed something, so the session does not wait for them. */
	noteInput(): void {
		this.generation.claude.userInput();
	}

	get hasMessageDisplay(): boolean {
		return this.generation.claude.has("MessageDisplay");
	}

	/** Runs the MessageDisplay hooks for the next lines of a streaming message. */
	displayText = (messageId: string, index: number, final: boolean, delta: string): Promise<string> =>
		this.generation.claude.displayText(messageId, index, final, delta);

	/** What the MessageDisplay hooks made of a completed message, outside the terminal interface. */
	displayedText(message: AgentMessage): Promise<string> | undefined {
		return this.generation.claude.displayed(message);
	}

	get sessionTitlePreview(): string | undefined {
		return this.generation.sessionTitlePreview;
	}

	startSessionTitle(message: string, changed: () => void): void {
		if (this.bindings?.mode === "tui" && !this.disposed && !this.replacement) {
			this.generation.startSessionTitle(message, changed);
		}
	}

	cancelSessionTitle(): void {
		this.generation.cancelSessionTitle();
	}

	async setSessionName(name: string): Promise<void> {
		this.checkActive();
		const generation = this.generation;
		await generation.setSessionName(name);
	}

	setModel(model: Model<string>, options?: ModelMutationOptions): Promise<void> {
		return this.selectModel(model, "set", options).then((accepted) => {
			if (!accepted) throw new Error(`No usable credentials for "${model.provider}"`);
		});
	}

	setExtensionModel(model: Model<string>): Promise<boolean> {
		return this.selectModel(model, "set");
	}

	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options?: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const scope = this.scopedModels.length
			? this.scopedModels
			: this.extensionRunner
					.getModelRegistry()
					.getAvailable()
					.map((model) => ({ model }));
		const selected = cycleModel(scope, this.model, direction === "forward" ? 1 : -1);
		if (!selected || selected.model === this.model) return;
		if (!(await this.selectModel(selected.model, "cycle", options, selected.thinkingLevel))) return;
		return { model: selected.model, thinkingLevel: this.thinkingLevel, isScoped: this.scopedModels.length > 0 };
	}

	getAvailableThinkingLevels(): ThinkingLevel[] {
		return this.model ? getSupportedThinkingLevels(this.model) : ["off"];
	}
	supportsThinking() {
		return this.model?.reasoning === true;
	}

	async cycleThinkingLevel(options?: ModelMutationOptions): Promise<ThinkingLevel | undefined> {
		if (!this.supportsThinking()) return;
		const levels = this.getAvailableThinkingLevels();
		const next = levels[(levels.indexOf(this.thinkingLevel) + 1) % levels.length];
		if (next === undefined) return;
		await this.setThinkingLevel(next, options);
		return next;
	}

	private async selectModel(
		model: Model<string>,
		source: "set" | "cycle",
		options?: ModelMutationOptions,
		thinking?: ThinkingLevel,
	): Promise<boolean> {
		this.checkActive();
		const generation = this.generation;
		const switchSource = options?.source ?? (source === "cycle" ? "command" : "sdk");
		await generation.claude.preModelSwitch(model, switchSource);
		return generation.writes.run(async () => {
			const auth =
				model.api === VIRTUAL_MODEL_API
					? generation.models.getModel(model.provider, model.id)?.api === VIRTUAL_MODEL_API
					: await generation.models.getAuth(model);
			if (!auth) return false;
			const previousModel = generation.model;
			await generation.session.appendModelChange(model.provider, model.id);
			generation.model = model;
			await this.persistThinking(
				generation,
				effectiveThinkingLevel(model, {
					explicit: thinking,
					session: previousModel && { model: previousModel, thinkingLevel: generation.thinking },
					saved: generation.settings.getAllModelThinkingLevels(),
					defaultLevel: generation.settings.getDefaultThinkingLevel(),
				}),
			);
			if (options?.persist) {
				generation.settings.setDefaultProvider(model.provider);
				generation.settings.setDefaultModel(model.id);
			}
			generation.notifyExtension({ type: "model_select", model, previousModel, source });
			generation.claude.postModelSwitch(previousModel, model, switchSource);
			return true;
		});
	}

	setThinkingLevel(level: ThinkingLevel, options?: ModelMutationOptions): Promise<void> {
		this.checkActive();
		const generation = this.generation;
		return generation.writes.run(async () => {
			await this.persistThinking(generation, effectiveThinkingLevel(generation.model, { explicit: level }));
			if (options?.persist) generation.settings.setDefaultThinkingLevel(level);
		});
	}

	private async persistThinking(generation: Generation, level: ThinkingLevel): Promise<void> {
		const previousLevel = generation.thinking;
		if (level === previousLevel) return;
		await generation.session.appendThinkingLevelChange(level);
		generation.thinking = level;
		generation.events.emit({ type: "thinking_level_changed", level });
		generation.notifyExtension({ type: "thinking_level_select", level, previousLevel });
	}

	async compact(customInstructions?: string) {
		this.checkActive();
		return this.exclusive(async (exclusiveSignal) =>
			this.machine.run(async (operationSignal) => {
				const signal = AbortSignal.any([exclusiveSignal, operationSignal]);
				if (signal.aborted) throw new Error("Compaction cancelled");
				const generation = this.generation;
				await generation.recoverInterruptedTools(signal, { activeOnly: true });
				const model = generation.model;
				if (!model) throw new Error("No model selected");
				const result = await runCompaction(generation, model, "manual", signal, customInstructions);
				if (!result) throw new Error("Compaction cancelled");
				return result;
			}),
		);
	}

	operation<T>(work: (generation: Generation, signal: AbortSignal) => Promise<T>): Promise<T> {
		this.checkActive();
		const generation = this.generation;
		return this.machine.run(
			async (signal) => {
				await generation.writes.flush();
				return work(generation, signal);
			},
			(aborted) => {
				if (!aborted && this.drain(generation)) return;
				this.input.retryIdleOffer(generation);
			},
		);
	}

	private async exclusive<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const exclusive = { controller: new AbortController(), settlement: Promise.withResolvers<void>() };
		this.replacement = exclusive;
		this.generation.cancelIdlePolicies();
		try {
			this.machine.cancel();
			this.abortBash();
			await Promise.allSettled([this.machine.wait(), this.shell?.completion]);
			return await work(exclusive.controller.signal);
		} finally {
			this.replacement = undefined;
			exclusive.settlement.resolve();
			this.input.retryIdleOffer(this.generation);
		}
	}

	/** New-generation startup may schedule turn-producing actions after the handover. */
	async whenReady(generation: Generation, work: () => Promise<void>): Promise<void> {
		if (this.replacement) await this.replacement.settlement.promise;
		if (generation !== this.generation || !generation.acceptActions || this.disposed) return;
		await work();
	}

	async replace(
		reason: ReplacementReason,
		stage: (old: Generation, signal: AbortSignal) => Promise<SessionManager | undefined>,
	): Promise<boolean> {
		this.checkActive();
		this.cancelSessionTitle();
		return this.exclusive((exclusiveSignal) =>
			this.machine.run(async (operationSignal) => {
				const signal = AbortSignal.any([exclusiveSignal, operationSignal]);
				if (signal.aborted) return true;
				const old = this.generation;
				old.acceptActions = false;
				try {
					await old.writes.flush();
					const session = await stage(old, signal).catch((error: unknown) => {
						if (!signal.aborted) throw error;
					});
					await old.writes.flush();
					if (!session) return true;
					if (signal.aborted) {
						if (session !== old.session) await session.close();
						return true;
					}
					let next: Generation | undefined;
					try {
						next = await this.stageGeneration(old, session, reason, signal);
					} finally {
						if (!next && session !== old.session) await session.close();
					}
					if (!next) return true;
					// Staging has succeeded. Once shutdown is dispatched, the handover commits.
					const previousSessionFile = old.session.getSessionFile();
					try {
						await Promise.all([
							this.shutdownExtensions(old, reason, session.getSessionFile()),
							this.stopShellTasks(old),
						]);
						old.observeHook({ event: "SessionEnd", reason });
						await old.claude.end(reason);
						if (reason === "reload") {
							next.claude.inherit(old.claude);
							next.pausedQueue = old.pausedQueue;
							for (const { kind, message } of old.queue.snapshot()) {
								const context = old.queuedContext.get(message);
								if (context) next.queuedContext.set(message, context);
								next.queue.enqueue(kind, message);
							}
							next.nextTurn.push(...old.nextTurn);
							next.deferred.push(...old.deferred);
						}
						await old.claude.close();
					} finally {
						old.acceptJournalActions = false;
						await old.writes.flush();
						this.generation = next;
						old.extensions.invalidate();
						const cleanup = await Promise.allSettled([
							session !== old.session ? old.session.close() : undefined,
							next.models !== old.models ? old.models.close() : undefined,
						]);
						for (const result of cleanup) {
							if (result.status === "rejected") this.events.emit({ type: "observer_error", error: result.reason });
						}
					}
					next.acceptActions = true;
					next.acceptJournalActions = true;
					try {
						await this.sessionStarted(next, signal, reason, previousSessionFile);
					} catch (error) {
						if (!signal.aborted) this.events.emit({ type: "observer_error", error });
					}
					return false;
				} finally {
					if (this.generation === old) old.acceptActions = true;
				}
			}),
		);
	}

	private async stageGeneration(
		old: Generation,
		session: SessionManager,
		reason: ReplacementReason,
		signal: AbortSignal,
	) {
		if (
			!this.options.buildGeneration &&
			(old.dependencies.extensions || reason === "reload" || session.getCwd() !== old.cwd)
		)
			throw new Error("Session replacement requires a generation builder for extensions and resource reload");
		const dependencies = this.options.buildGeneration
			? await this.options.buildGeneration(session, reason, signal)
			: { ...old.dependencies, extensions: undefined };
		let next: Generation | undefined;
		try {
			if (dependencies.extensions === old.extensions)
				throw new Error("Session replacement requires a fresh extension runner");
			signal.throwIfAborted();
			const sharesModels = dependencies.models === old.models;
			if (sharesModels && old.registeredProviders)
				throw new Error("Session replacement requires isolated extension provider registrations");
			const options =
				reason === "reload"
					? { ...this.options, activeTools: old.catalog.requestedTools, usesDefaultTools: false }
					: this.options;
			const crossWorkspace = session.getCwd() !== old.cwd;
			if (
				crossWorkspace &&
				(dependencies.settings === old.settings ||
					dependencies.resources === old.resources ||
					(dependencies.hooks !== undefined && dependencies.hooks === old.dependencies.hooks))
			)
				throw new Error("A different workspace requires its own settings, resources and hook declarations");
			if (
				dependencies.settings === old.settings &&
				dependencies.projectTrusted !== undefined &&
				dependencies.projectTrusted !== old.settings.isProjectTrusted()
			)
				throw new Error("A trust change requires staged workspace settings");
			const configured = await prepareWorkspace(
				{
					...dependencies,
					agentDir: dependencies.agentDir ?? this.options.agentDir,
					applyThemePaths: dependencies.applyThemePaths ?? this.options.applyThemePaths,
				},
				session.getCwd(),
				this.options.toolOptions,
				(event) => this.events.emit(event),
				signal,
				dependencies.resources !== old.resources,
			);
			if (reason === "reload" && configured.claudeHooks) {
				const config = configured.claudeHooks;
				const sources = new Set(config.files.map(({ path }) => path));
				const held = old.claude.heldConfigFiles.filter((path) => sources.has(path));
				configured.claudeHooks = recoverClaudeHooks(config, old.dependencies.claudeHooks, held);
				// Native declarations can share the unreadable or vetoed hooks.json with Claude settings.
				const keep = new Set(held);
				for (const diagnostic of config.loadErrors ?? []) {
					if (!sources.has(diagnostic.source)) continue;
					this.events.emit({ type: "hook_load_diagnostic", diagnostic });
					keep.add(diagnostic.source);
				}
				if (keep.size) {
					const retained = old.dependencies.hooks?.filter(({ source }) => keep.has(source)) ?? [];
					const hooks = [...(configured.hooks ?? []).filter(({ source }) => !keep.has(source)), ...retained];
					const order = (source: string) => config.files.findIndex(({ path }) => path === source);
					configured.hooks = hooks.sort((a, b) => order(a.source) - order(b.source));
				}
			}
			const experimental =
				reason === "reload"
					? old.experimental
					: await sessionExperiments(session, configured.settings, reason === "resume", options.experimental);
			next = new Generation(
				session,
				configured,
				{
					...options,
					experimental,
					mode: this.mode,
					folding:
						old.requestedFolding === old.settings.getContextFolding()
							? configured.settings.getContextFolding()
							: old.requestedFolding,
					toolOptions: configured.toolOptions,
				},
				this.events,
				this.machine,
			);
			this.bind(next, sharesModels);
			signal.throwIfAborted();
			return next;
		} catch (error) {
			const stagedRunner = next?.extensions ?? dependencies.extensions;
			if (stagedRunner !== old.extensions) stagedRunner?.invalidate();
			if (dependencies.models !== old.models) await dependencies.models.close();
			if (signal.aborted) return;
			throw error;
		}
	}

	newSession = (...args: Parameters<SessionOperations["newSession"]>) => this.lifecycle.newSession(...args);
	switchSession = (...args: Parameters<SessionOperations["switchSession"]>) => this.lifecycle.switchSession(...args);
	fork = (...args: Parameters<SessionOperations["fork"]>) => this.lifecycle.fork(...args);
	navigateTree = (...args: Parameters<SessionOperations["navigateTree"]>) => this.lifecycle.navigateTree(...args);
	reload = () => this.lifecycle.reload();

	createReplacedSessionContext() {
		return this.extensionRunner.createReplacedSessionContext(
			(message, options) => this.sendCustomMessage(message, options),
			(content, options) => this.sendUserMessage(content, options),
		);
	}

	requestShutdown() {
		const callback = this.bindings?.shutdownHandler ?? this.options.onShutdown;
		if (callback) callback();
		else this.generation.detach(this.dispose());
	}

	dispose(): Promise<void> {
		if (!this.disposal) {
			this.disposed = true;
			this.cancelSessionTitle();
			this.disposal = Promise.resolve().then(() => this.disposeGeneration());
		}
		return this.disposal;
	}

	private async shutdownExtensions(
		generation: Generation,
		reason: ReplacementReason | "quit",
		targetSessionFile?: string,
	): Promise<void> {
		if (!generation.extensions.hasHandlers("session_shutdown")) return;
		try {
			await awaitPolicy(
				() => generation.extensions.emit({ type: "session_shutdown", reason, targetSessionFile }),
				AbortSignal.abort(),
				{ finishAfterAbort: true },
			);
		} catch (error) {
			// Handler faults are reported by the runner, including the owning extension's path.
			if (!(error instanceof ExtensionPolicyTimeout)) this.events.emit({ type: "observer_error", error });
		}
	}

	private async stopShellTasks(generation: Generation): Promise<void> {
		for (const warning of (await generation.shellTasks?.close()) ?? []) {
			this.events.emit({ type: "observer_error", error: new Error(warning) });
		}
	}

	private async disposeGeneration(): Promise<void> {
		const outgoing = this.generation;
		const [, cleanup] = await Promise.all([this.abort(), outgoing.shellTasks?.close()]);
		const generation = this.generation;
		const errors: unknown[] = (cleanup ?? []).map((warning) => new Error(warning));
		if (generation !== outgoing) {
			for (const warning of (await generation.shellTasks?.close()) ?? []) errors.push(new Error(warning));
		}
		const wasActive = generation.acceptActions;
		generation.acceptActions = false;
		try {
			await generation.writes.flush();
			if (wasActive) {
				await this.shutdownExtensions(generation, "quit");
				await generation.hook({ event: "SessionEnd", reason: "quit" });
				await generation.claude.end("quit");
			}
		} catch (error) {
			errors.push(error);
		}
		await generation.claude.close();
		generation.acceptJournalActions = false;
		await generation.writes.flush();
		generation.extensions.invalidate();
		const results = await Promise.allSettled([generation.session.close(), generation.models.close()]);
		for (const result of results) {
			if (result.status === "rejected") errors.push(result.reason);
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "Failed to close the session runtime");
	}
}
