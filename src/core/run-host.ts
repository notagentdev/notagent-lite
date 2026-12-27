import { isDeepStrictEqual } from "node:util";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type Context, getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import type { InputReservation, RunEvent, RunHost, RunTurn } from "../agent/index.ts";
import { estimateRequestTokens, shouldCompact } from "../compaction/index.ts";
import {
	effectiveThinkingLevel,
	keepsSystemMessagesInPlace,
	type StreamOptions,
	VIRTUAL_MODEL_API,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "../models/index.ts";
import { estimateTokens, type SessionManager } from "../session/index.ts";
import { applyBoundary, dispatchBoundary } from "./boundary.ts";
import { runCompaction } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions } from "./create.ts";
import { maintainFolds, measureContext } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { ReadHistory } from "./read-history.ts";
import { convertToLlm, isContextMessage, projectRequestSystem, streamRequest } from "./request.ts";
import { errorText } from "./retry.ts";
import { toolHooks } from "./tool-execution.ts";

/** The session file did not take the prompt, so the sender has to keep it. */
export class PromptNotSavedError extends Error {
	constructor(cause: unknown) {
		super(`Could not save the prompt: ${errorText(cause)}`, { cause });
		this.name = "PromptNotSavedError";
	}
}

type RouterCheckpoint = { leaf: string | null; state: unknown };
const routerStates = new WeakMap<ReturnType<SessionManager["getHeader"]>, Map<string, RouterCheckpoint>>();

/** A cached value is valid only if the previous leaf is still an ancestor. Cache misses as well as hits. */
function virtualModelState(session: SessionManager, provider: string, modelId: string): unknown {
	const header = session.getHeader();
	let checkpoints = routerStates.get(header);
	if (!checkpoints) {
		checkpoints = new Map();
		routerStates.set(header, checkpoints);
	}
	const key = JSON.stringify([provider, modelId]);
	const cached = checkpoints.get(key);
	const leaf = session.getLeafId();
	let state: unknown;
	for (let id = leaf; id !== null; ) {
		if (id === cached?.leaf) {
			state = cached.state;
			break;
		}
		const entry = session.getEntry(id);
		if (!entry) break;
		id = entry.parentId;
		if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
		const data = entry.data as Partial<VirtualModelStateData> | undefined;
		if (data?.provider === provider && data.modelId === modelId && "state" in data) {
			state = data.state;
			break;
		}
	}
	checkpoints.set(key, { leaf, state });
	return state;
}

export class SessionRunHost implements RunHost {
	private readonly generation: Generation;
	readonly repeatBreaker: Generation["repeatBreaker"];
	readonly toolExecution: RunHost["toolExecution"];
	readonly clock = { now: () => Date.now(), monotonicNow: () => performance.now() };
	private readonly options: CreateSessionRuntimeOptions;
	private initial: AgentMessage[];
	private maintenance?: Promise<unknown>;
	private readonly publishedEnds = new WeakSet<AgentMessage>();
	private turnIndex = -1;
	private turnOpen = false;
	private startedMessage?: AgentMessage;
	private committedTurnMessage?: AgentMessage;
	private streamed = false;
	private boundaryDispatched = false;
	private readonly onResponseCommitted: () => void;
	private readonly reservations = new WeakMap<InputReservation, Map<number, AgentMessage>>();
	private readonly started = new WeakSet<AgentMessage>();
	private failed?: AssistantMessage;
	private readonly turnMessages: AgentMessage[] = [];
	private requestIndex = 0;
	private compactionLeaf?: string | null;
	lastModel?: NonNullable<Generation["model"]>;
	private physicalThinkingLevel?: ThinkingLevel;
	private exposedTools = new Set<string>();
	private sentForcedTokens?: number;
	/** Whether the last attempt ran tools. */
	receivedToolResults = false;
	/** Whether a hook ended the last attempt. */
	endedByHook = false;

	constructor(
		generation: Generation,
		options: CreateSessionRuntimeOptions,
		initial: AgentMessage[],
		onResponseCommitted: () => void,
	) {
		this.generation = generation;
		this.options = options;
		this.initial = initial;
		this.onResponseCommitted = onResponseCommitted;
		this.toolExecution = options.toolExecution;
		this.repeatBreaker = generation.repeatBreaker;
	}

	beginAttempt(failed?: AssistantMessage): void {
		this.turnOpen = false;
		this.startedMessage = undefined;
		this.turnMessages.length = 0;
		this.failed = failed;
		this.turnIndex = -1;
		this.receivedToolResults = false;
		this.endedByHook = false;
	}

	private startTurn(): void {
		if (this.turnOpen) return;
		this.turnOpen = true;
		this.boundaryDispatched = false;
		this.committedTurnMessage = undefined;
		this.streamed = false;
		const generation = this.generation;
		generation.events.emit({ type: "turn_start" });
		generation.notifyExtension({ type: "turn_start", turnIndex: ++this.turnIndex, timestamp: Date.now() });
		generation.observeHook({ event: "TurnStarted", turn_number: ++generation.turnNumber }, generation.signal);
	}

	private startMessage(message: AgentMessage): void {
		this.startTurn();
		this.startedMessage = message;
		this.generation.notify({
			type: "message_start",
			message: message.role === "assistant" ? message : structuredClone(message),
		});
	}

	async admitStartup(signal: AbortSignal, admission: "initial" | "queue" | "continue"): Promise<boolean> {
		const generation = this.generation;
		signal.throwIfAborted();
		if (admission === "queue" && !(await this.admitAtStart(signal))) return false;
		const startup = this.initial;
		let unsaved = startup.some(({ role }) => role === "user");
		try {
			if (startup.length) {
				const patch = await this.prepareTurn(signal);
				if (patch) this.turnMessages.push(patch);
			}
			this.initial = [];
			for (const message of startup) {
				const committed = await this.commitMessage(message, signal);
				if (message.role === "user") unsaved = false;
				if (generation.nextTurn[0] === message) generation.nextTurn.shift();
				this.turnMessages.push(committed);
				generation.publishMessage({ type: "message_end", message: committed });
			}
		} catch (error) {
			throw unsaved && !signal.aborted ? new PromptNotSavedError(error) : error;
		}
		if (admission === "continue") await this.admitAtStart(signal);
		await this.flushDeferred(signal);
		await generation.writes.flush();
		return true;
	}

	joinMaintenance(): Promise<unknown> {
		return Promise.allSettled(this.maintenance ? [this.maintenance] : []);
	}

	private ownMaintenance<T>(work: Promise<T>): Promise<T> {
		this.maintenance = work;
		return work;
	}

	async prepareTurn(signal: AbortSignal) {
		const generation = this.generation;
		generation.applyPendingFolding();
		return generation.writes.run(async () => {
			signal.throwIfAborted();
			const plan = generation.promptPatch();
			if (!plan) return undefined;
			this.startMessage(plan.message);
			try {
				const message = await generation.commitPromptPatch(plan, signal);
				this.started.add(message);
				this.publishedEnds.add(message);
				generation.publishMessage({ type: "message_end", message });
				return message;
			} catch (error) {
				generation.publishMessage({ type: "message_end", message: plan.message, uncommitted: true });
				throw error;
			}
		});
	}

	async prepareRequest(signal: AbortSignal) {
		const generation = this.generation;
		signal.throwIfAborted();
		const selection = await this.options.prepareRequest?.({
			model: generation.model,
			thinkingLevel: generation.thinking,
			signal,
			requestIndex: this.requestIndex,
		});
		signal.throwIfAborted();
		const selected = selection?.model ?? generation.model;
		if (!selected) throw new Error("No model selected");
		const staged = generation.beforeNextRequest;
		let override = selection?.messages;
		if (staged?.length) {
			const messages = staged.splice(0);
			const committed = [];
			for (const message of messages) committed.push(await generation.commit(message, { signal, announce: true }));
			if (override) override = [...override, ...committed];
		}
		// A wire-payload hook can remove the evidence a read backreference depends on.
		generation.opaquePayload = Boolean(
			selection?.options?.onPayload ||
				this.options.streamOptions?.onPayload ||
				generation.extensions.hasHandlers("before_provider_request"),
		);
		const context = await this.requestContext(signal, override);
		const reason = this.failed ? "retry" : this.requestIndex === 0 ? "user" : "continuation";
		const failed = this.failed;
		this.requestIndex++;
		this.failed = undefined;
		const routerState =
			selected.api === VIRTUAL_MODEL_API
				? virtualModelState(generation.session, selected.provider, selected.id)
				: undefined;
		const options: Extract<StreamOptions, { streamMode?: undefined }> = {
			transport: generation.settings.getTransport(),
			...generation.settings.getProviderRetrySettings(),
			thinkingBudgets: generation.settings.getThinkingBudgets(),
			...generation.requestOptions(selected),
			...selection?.options,
			sessionId: generation.session.getSessionId(),
			route: { reason, failed, state: structuredClone(routerState) },
			beforeDispatch: async ({ model, thinkingLevel, state }, request) => {
				signal.throwIfAborted();
				if (selected.api === VIRTUAL_MODEL_API && state !== undefined && !isDeepStrictEqual(state, routerState)) {
					await this.saveRouterState(selected, state);
					signal.throwIfAborted();
				}
				this.lastModel = model;
				generation.setDispatchedModel(model);
				this.physicalThinkingLevel = thinkingLevel;
				let sending = request;
				const customContext =
					override !== undefined ||
					generation.extensions.hasHandlers("context") ||
					generation.extensions.hasHandlers("context_with_system");
				if (await this.ownMaintenance(maintainFolds(generation, model, signal)))
					sending = await this.requestContext(signal, override);
				generation.allowPrunedRecovery =
					generation.experimental.pruneOutputs && !generation.opaquePayload && !customContext;
				const inPlace = keepsSystemMessagesInPlace(model);
				const measure = (context: Context) =>
					customContext ? estimateRequestTokens(context, inPlace) : measureContext(generation, model, true);
				const settings = generation.settings.getCompactionSettings(model);
				const exceedsBudget = (context: Context) =>
					settings.enabled && model.contextWindow > 0 && shouldCompact(measure(context), model.contextWindow, settings);
				const leaf = generation.session.getLeafId();
				if (exceedsBudget(sending) && this.compactionLeaf !== leaf && !generation.compactionBackoff.skip()) {
					let compacted: Awaited<ReturnType<typeof runCompaction>>;
					try {
						compacted = await this.ownMaintenance(runCompaction(generation, model, "threshold", signal));
					} catch (error) {
						this.reportObserverError(error);
					}
					this.compactionLeaf = generation.session.getLeafId();
					if (compacted) {
						sending = await this.requestContext(signal, override);
						if (exceedsBudget(sending)) throw new Error("Request still exceeds the context budget after compaction");
					}
				}
				signal.throwIfAborted();
				const tools = customContext
					? getCurrentTools(sending.messages)
					: [...generation.session.getSystemState().tools.values()].filter(
							({ name }) => !generation.catalog.hiddenNames.has(name),
						);
				this.exposedTools = new Set(tools.map(({ name }) => name));
				const head = sending.messages[0];
				this.sentForcedTokens =
					generation.runSystemOptions?.forceSystemPrompt !== undefined && head?.role === "system"
						? estimateTokens(head)
						: undefined;
				return sending;
			},
		};
		return {
			model: selected,
			thinkingLevel: effectiveThinkingLevel(selected, { explicit: selection?.thinkingLevel ?? generation.thinking }),
			context,
			options,
		};
	}

	private async saveRouterState(selected: NonNullable<Generation["model"]>, state: unknown): Promise<void> {
		const { session, writes } = this.generation;
		const data: VirtualModelStateData = { provider: selected.provider, modelId: selected.id, state };
		await writes.run(async () => {
			const leaf = session.getLeafId();
			this.generation.announceEntry(await session.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data));
			// The entry adds nothing to the context, so it is no reason to compact again.
			if (this.compactionLeaf === leaf) this.compactionLeaf = session.getLeafId();
		});
	}

	private async requestContext(signal: AbortSignal, override?: readonly AgentMessage[]): Promise<Context> {
		const generation = this.generation;
		const journal = generation.project().messages;
		if (
			!override &&
			!generation.extensions.hasHandlers("context") &&
			!generation.extensions.hasHandlers("context_with_system")
		) {
			const view = generation.requestView();
			const forced = generation.forcedHead();
			return { messages: forced ? [forced, ...view.conversation] : view.messages.slice() };
		}
		const system = override ? getCurrentSystemMessage(journal) : undefined;
		const messages = (override ? [...(system ? [system] : []), ...override] : journal).filter(isContextMessage);
		const transformed = await awaitPolicy(() => generation.extensions.emitContext(messages), signal);
		const converted = convertToLlm(
			projectRequestSystem(transformed, generation.catalog.hiddenNames, generation.runSystemOptions?.forceSystemPrompt),
		);
		const reads = generation.experimental.unchangedReads && !generation.opaquePayload ? new ReadHistory() : undefined;
		return { messages: reads ? converted.map((m) => reads.project(m)) : converted };
	}

	stream = (model: Parameters<RunHost["stream"]>[0], context: Context, options: StreamOptions) =>
		streamRequest(this.generation, model, context, options);

	private async commitMessage(message: AgentMessage, signal?: AbortSignal): Promise<AgentMessage> {
		const announceStart = message.role !== "assistant" || !this.streamed;
		if (announceStart) this.startMessage(message);
		const finalized =
			message.role === "assistant" && this.physicalThinkingLevel !== undefined
				? { ...message, thinkingLevel: this.physicalThinkingLevel }
				: message;
		try {
			const committed = await this.generation.commit(finalized, { signal });
			if (announceStart) this.started.add(committed);
			if (committed.role !== "toolResult") this.committedTurnMessage = committed;
			return committed;
		} catch (error) {
			if (announceStart) this.generation.publishMessage({ type: "message_end", message, uncommitted: true });
			throw error;
		}
	}

	commit: RunHost["commit"] = async (message) => {
		// The loop intentionally finalizes completed or cancelled tool exchanges even after abort.
		const committed = await this.commitMessage(message);
		if (
			committed.role === "assistant" &&
			committed.stopReason !== "aborted" &&
			committed.stopReason !== "error" &&
			!this.generation.signal?.aborted
		) {
			const id = this.generation.messageIds.get(committed);
			if (id && this.sentForcedTokens !== undefined) this.generation.forcedUsage.set(id, this.sentForcedTokens);
			this.onResponseCommitted();
		}
		return committed;
	};

	resolveTool: RunHost["resolveTool"] = (name) =>
		this.exposedTools.has(name) ? this.generation.catalog.resolve(name) : undefined;
	beforeToolCall: NonNullable<RunHost["beforeToolCall"]> = (...args) =>
		toolHooks(this.generation).beforeToolCall?.(...args);
	afterToolCall: NonNullable<RunHost["afterToolCall"]> = (...args) =>
		toolHooks(this.generation).afterToolCall?.(...args);

	reserveInput: RunHost["reserveInput"] = (kind) => {
		if (this.generation.signal?.aborted) return undefined;
		const settings = this.generation.settings;
		const reservation = this.generation.queue.reserve(
			kind,
			kind === "steer" ? settings.getSteeringMode() : settings.getFollowUpMode(),
		);
		if (reservation)
			this.reservations.set(reservation, new Map(reservation.items.map(({ id, message }) => [id, message])));
		return reservation;
	};

	commitInput = (reservation: InputReservation, id: number, signal: AbortSignal) =>
		this.generation.writes.run(async () => {
			const generation = this.generation;
			const candidate = this.reservations.get(reservation)?.get(id);
			if (!candidate || signal.aborted) return undefined;
			if (candidate.role === "user") await generation.recoverInterruptedToolsWithinWriter(signal);
			if (signal.aborted) return undefined;
			const finalized = await generation.finalize(candidate, signal);
			if (signal.aborted) return undefined;
			const committed = await generation.queue.admit(reservation, id, () => generation.appendFinalized(finalized));
			if (!committed) return undefined;
			this.startMessage(committed);
			this.started.add(committed);
			this.committedTurnMessage = committed;
			const context = generation.queuedContext.get(candidate);
			if (context) {
				generation.publishMessage({ type: "message_end", message: committed });
				this.publishedEnds.add(committed);
				// The prompt is already admitted. A context failure must never restore that input.
				await generation.commitWithinWriter(context, { announce: true });
			}
			return committed;
		});

	releaseInput: RunHost["releaseInput"] = (reservation) => this.generation.queue.release(reservation);

	private async admitAtStart(signal: AbortSignal) {
		const reservation = this.reserveInput("steer") ?? this.reserveInput("followUp");
		if (!reservation) return false;
		let admitted = false;
		try {
			const patch = await this.prepareTurn(signal);
			if (patch) this.turnMessages.push(patch);
			for (const { id } of reservation.items) {
				const message = await this.commitInput(reservation, id, signal);
				if (message) {
					admitted = true;
					this.turnMessages.push(message);
					if (!this.publishedEnds.has(message)) this.generation.publishMessage({ type: "message_end", message });
				}
			}
		} finally {
			this.releaseInput(reservation);
		}
		return admitted;
	}

	async flushDeferred(signal?: AbortSignal) {
		const generation = this.generation;
		while (generation.deferred.length && !signal?.aborted) {
			const message = generation.deferred[0];
			if (!message) break;
			await generation.commit(message, { signal, announce: true });
			generation.deferred.shift();
		}
	}

	async finishTurn(turn: RunTurn, signal: AbortSignal): Promise<"continue" | "end" | undefined> {
		const generation = this.generation;
		const messageEntryId = generation.messageIds.get(turn.message);
		if (!messageEntryId) throw new Error("Turn message was not committed");
		const toolResultEntryIds = turn.toolResults.map((message) => {
			const id = generation.messageIds.get(message);
			if (!id) throw new Error("Turn tool result was not committed");
			return id;
		});
		const outcome =
			turn.message.stopReason === "error" ? "error" : turn.message.stopReason === "aborted" ? "aborted" : "completed";
		if (turn.toolResults.length) this.receivedToolResults = true;
		await this.ownMaintenance(generation.claude.postToolBatch(turn.message, turn.toolResults, signal));
		this.endedByHook = generation.claude.takeTurnStop();
		await this.ownMaintenance(this.flushDeferred(signal));
		if (signal.aborted || outcome === "aborted") return;
		this.boundaryDispatched = true;
		const continued = await applyBoundary(
			generation,
			{ type: "turn_end", turnIndex: this.turnIndex, ...turn, messageEntryId, toolResultEntryIds, outcome },
			signal,
		);
		return this.endedByHook ? "end" : continued ? "continue" : undefined;
	}

	emit(event: RunEvent): void {
		const generation = this.generation;
		switch (event.type) {
			case "agent_end":
			case "agent_start":
			case "turn_start":
				return;
			case "turn_end":
				this.notifyAbortedTurn(event.message, event.toolResults);
				this.turnOpen = false;
				generation.events.emit(event);
				return;
			case "message_start":
				if (this.started.has(event.message)) return;
				this.startMessage(event.message);
				this.streamed = event.message.role === "assistant";
				return;
			case "message_end":
				if (!this.publishedEnds.has(event.message)) generation.publishMessage(event);
				return;
			default:
				generation.notify(event);
		}
	}

	completeAttempt(messages: AgentMessage[]): AgentMessage[] {
		if (this.turnOpen) {
			const message = this.turnMessages.at(-1) ?? this.startedMessage;
			if (message) {
				this.notifyAbortedTurn(message, []);
				this.generation.events.emit({ type: "turn_end", message, toolResults: [] });
			}
			this.turnOpen = false;
		}
		return [...this.turnMessages, ...messages];
	}

	private notifyAbortedTurn(message: AgentMessage, toolResults: RunTurn["toolResults"]): void {
		const generation = this.generation;
		const aborted = generation.signal?.aborted || (message.role === "assistant" && message.stopReason === "aborted");
		if (this.boundaryDispatched || !aborted || !generation.extensions.hasHandlers("turn_end")) return;
		this.boundaryDispatched = true;
		const committed = generation.messageIds.has(message) ? message : this.committedTurnMessage;
		generation.detach(
			dispatchBoundary(generation, {
				type: "turn_end",
				turnIndex: this.turnIndex,
				message: committed ?? message,
				messageEntryId: committed ? (generation.messageIds.get(committed) ?? "") : "",
				toolResults,
				toolResultEntryIds: toolResults.flatMap((result) => generation.messageIds.get(result) ?? []),
				outcome: "aborted",
			}),
		);
	}

	reportObserverError(error: unknown): void {
		this.generation.events.emit({ type: "observer_error", error });
	}
}
