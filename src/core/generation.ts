import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	contentText,
	getCurrentSystemMessage,
	getToolStateChanges,
	type Model,
	type SystemMessage,
} from "@earendil-works/pi-ai";
import { InputQueue } from "../agent/index.ts";
import type { SettingsManagerContract } from "../config/index.ts";
import { createExtensionRuntime, ExtensionRunner } from "../extensions/index.ts";
import { createContextFoldToolDefinition } from "../fold/index.ts";
import { HookDispatcher, type HookEvent, type HookInvocation } from "../hooks/index.ts";
import { effectiveThinkingLevel, isThinkingLevel, ModelRegistry } from "../models/index.ts";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type ResourceExtensionPaths,
	type ResourceLoader,
} from "../resources/index.ts";
import type { SessionManager } from "../session/index.ts";
import type { CreateSessionRuntimeOptions, SessionDependencies } from "./create.ts";
import type { RuntimeEvent, SessionEvents } from "./events.ts";
import { foldHost } from "./fold-host.ts";
import { SessionFoldIndex } from "./fold-index.ts";
import { awaitPolicy } from "./policy.ts";
import { projectSystemMessage } from "./request.ts";
import { RequestProjection } from "./request-projection.ts";
import type { RuntimeState } from "./state.ts";
import { ToolCatalog } from "./tool-catalog.ts";
import { ToolWork } from "./tool-execution.ts";
import type { QueueSnapshot } from "./types.ts";
import { SessionWrites } from "./writes.ts";

type Notification = Parameters<ExtensionRunner["emit"]>[0];
type MessageEvent = Extract<RuntimeEvent, { type: "message_start" | "message_end" }>;

export function userText(message: AgentMessage): string {
	if (message.role !== "user" && message.role !== "custom") return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

export class Generation {
	readonly dependencies: SessionDependencies;
	readonly session: SessionManager;
	readonly extensions: ExtensionRunner;
	readonly settings: SettingsManagerContract;
	readonly resources: ResourceLoader;
	readonly writes = new SessionWrites();
	readonly toolWork = new ToolWork();
	readonly events: SessionEvents;
	private readonly inventory: ToolCatalog;
	private toolsDirty = false;
	readonly queue: InputQueue;
	pausedQueue = false;
	readonly queuedContext = new WeakMap<AgentMessage, AgentMessage>();
	private foldingEnabled: boolean;
	private pendingFolding?: boolean;
	readonly messageIds = new WeakMap<AgentMessage, string>();
	readonly machine: RuntimeState;
	readonly deferred: AgentMessage[] = [];
	readonly nextTurn: AgentMessage[] = [];
	readonly hooks?: HookDispatcher;
	private readonly foldIndex: SessionFoldIndex;
	private readonly requestProjection = new RequestProjection();
	model?: Model<string>;
	thinking: ThinkingLevel = "off";
	runSystemOptions?: BuildSystemPromptOptions;
	private promptOptions: BuildSystemPromptOptions;
	turnNumber = 0;
	acceptActions = false;
	acceptJournalActions = false;
	compaction?: AbortController;
	starting = false;
	registeredProviders = false;
	extensionResourcePaths: ResourceExtensionPaths = {};
	pendingBash: AgentMessage[] = [];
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
		this.queue = new InputQueue((change) => {
			if (this.acceptActions) this.events.emit({ type: "queue_changed", change });
		});
		this.inventory = new ToolCatalog(this.extensions, session.getCwd(), dependencies.shell, {
			active: options.activeTools ?? this.settings.getDefaultTools(),
			tools: options.customTools,
			builtInOptions: options.toolOptions,
			wrapTool: (tool) => this.toolWork.wrap(tool),
			fold: createContextFoldToolDefinition(foldHost(this)),
			folding: this.folding,
		});
		this.promptOptions = this.buildSystemOptions();
		if (options.activeTools === undefined) this.restoreTools();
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
			selectedTools: base.selectedTools,
			hiddenTools: base.hiddenTools,
			toolSnippets: { ...base.toolSnippets, ...run.toolSnippets },
			toolGuidelines: { ...base.toolGuidelines, ...run.toolGuidelines },
		};
	}

	systemSnapshot(): SystemMessage {
		const prior = getCurrentSystemMessage(this.session.getProjectionView().messages);
		const options = this.requestSystemOptions;
		return {
			role: "system",
			content: prior ? contentText(prior.content) : "",
			sections: buildSystemPromptSections(options),
			...(this.inventory.declarations.length ? { toolsAdded: this.inventory.declarations } : {}),
			timestamp: prior?.timestamp ?? 0,
		};
	}

	checkpointSystem(): SystemMessage {
		const system = this.systemSnapshot();
		const forced = this.runSystemOptions?.forceSystemPrompt;
		const { sections, ...header } = system;
		return projectSystemMessage(
			forced === undefined ? system : { ...header, content: forced },
			this.catalog.hiddenNames,
		);
	}

	get requestSystemPrompt(): string {
		return buildSystemPrompt(this.requestSystemOptions);
	}

	requestView() {
		return this.requestProjection.update(this.project(), this.catalog.hiddenNames);
	}

	forcedHead(): SystemMessage | undefined {
		const forced = this.runSystemOptions?.forceSystemPrompt;
		if (forced === undefined) return undefined;
		const hidden = this.catalog.hiddenNames;
		const { tools, timestamp } = this.session.getSystemState();
		const toolsAdded = [...tools.values()].filter(({ name }) => !hidden.has(name));
		return {
			role: "system",
			content: forced,
			...(toolsAdded.length ? { toolsAdded } : {}),
			timestamp: timestamp ?? Date.now(),
		};
	}

	promptPatch(): SystemMessage | undefined {
		const { sections, tools } = this.session.getSystemState();
		const patch = diffSystemPromptSections(sections, buildSystemPromptSections(this.requestSystemOptions));
		const { toolsAdded, toolsRemoved } = getToolStateChanges([...tools.values()], this.inventory.declarations);
		if (!patch && !toolsAdded.length && !toolsRemoved.length) return undefined;
		return {
			role: "system",
			content: "",
			...(patch ? { sections: patch } : {}),
			...(toolsAdded.length ? { toolsAdded } : {}),
			...(toolsRemoved.length ? { toolsRemoved } : {}),
			timestamp: Date.now(),
		};
	}

	get systemOptions(): BuildSystemPromptOptions {
		this.refreshTools();
		return this.promptOptions;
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

	setSessionName(name: string): Promise<void> {
		return this.writes.run(async () => {
			const previous = this.session.getSessionName();
			await this.session.appendSessionInfo(name.trim());
			const nameAfter = this.session.getSessionName();
			if (previous !== nameAfter) this.notify({ type: "session_info_changed", name: nameAfter });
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
		catalog.restoreActive([...state.tools.keys()], mentioned);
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

	foldAnalysis() {
		this.foldIndex.setSystemProjection(
			this.catalog.hiddenNames,
			this.runSystemOptions?.forceSystemPrompt !== undefined,
		);
		return this.foldIndex.analysis();
	}

	foldReplacements() {
		return this.folding ? this.foldIndex.replacements() : [];
	}

	project() {
		return this.folding ? this.foldIndex.project() : this.foldIndex.unfolded();
	}

	private buildSystemOptions(): BuildSystemPromptOptions {
		return {
			cwd: this.cwd,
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
	}

	queueInputs(items: readonly { kind: "steer" | "followUp"; message: AgentMessage }[]): QueueSnapshot {
		const result: QueueSnapshot = { steering: [], followUp: [] };
		for (const { kind, message } of items) {
			const images =
				(message.role === "user" || message.role === "custom") && typeof message.content !== "string"
					? message.content.flatMap((part) => (part.type === "image" ? [{ ...part }] : []))
					: [];
			result[kind === "steer" ? "steering" : "followUp"].push({ text: userText(message), images });
		}
		return result;
	}

	async hook<E extends HookEvent>(invocation: HookInvocation<E> & { event: E }, signal?: AbortSignal) {
		const result = await this.hooks?.dispatch<E>(invocation, signal);
		for (const diagnostic of result?.diagnostics ?? []) this.events.emit({ type: "hook_diagnostic", diagnostic });
		return result;
	}

	observeHook(invocation: HookInvocation, signal?: AbortSignal): void {
		if (this.hooks) this.detach(this.hook(structuredClone(invocation), signal));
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

	recoverInterruptedTools(signal?: AbortSignal): Promise<void> {
		return this.writes.run(() => this.recoverInterruptedToolsWithinWriter(signal));
	}

	async recoverInterruptedToolsWithinWriter(signal?: AbortSignal): Promise<void> {
		for (const { toolCall } of this.session.pendingToolCalls()) {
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
		this.messageIds.set(committed, id);
		return committed;
	}
}
