import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type Context, getCurrentTools } from "@earendil-works/pi-ai";
import type { InputReservation, RunEvent, RunHost, RunTurn } from "../agent/index.ts";
import { estimateRequestTokens, shouldCompact } from "../compaction/index.ts";
import { effectiveThinkingLevel, type StreamOptions } from "../models/index.ts";
import { applyBoundary } from "./boundary.ts";
import { runCompaction } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions } from "./create.ts";
import { applyReminder, measureContext } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { convertToLlm, requestTranscript, streamRequest } from "./request.ts";
import { toolHooks } from "./tool-execution.ts";

export class SessionRunHost implements RunHost {
	private readonly generation: Generation;
	readonly toolExecution: RunHost["toolExecution"];
	readonly clock = { now: () => Date.now(), monotonicNow: () => performance.now() };
	private readonly options: CreateSessionRuntimeOptions;
	private initial: AgentMessage[];
	private maintenance?: Promise<unknown>;
	private readonly publishedEnds = new WeakSet<AgentMessage>();
	private turnIndex = -1;
	private turnOpen = false;
	private startedMessage?: AgentMessage;
	private streamed = false;
	private drainAtStart = false;
	private readonly reservations = new WeakMap<InputReservation, Map<number, AgentMessage>>();
	private readonly started = new WeakSet<AgentMessage>();
	private failed?: AssistantMessage;
	private readonly turnMessages: AgentMessage[] = [];
	private requestIndex = 0;
	private compactionLeaf?: string | null;
	lastModel?: NonNullable<Generation["model"]>;
	private physicalThinkingLevel?: ThinkingLevel;
	private exposedTools = new Set<string>();

	constructor(generation: Generation, options: CreateSessionRuntimeOptions, initial: AgentMessage[]) {
		this.generation = generation;
		this.options = options;
		this.initial = initial;
		this.toolExecution = options.toolExecution;
	}

	beginAttempt(failed?: AssistantMessage, drainAtStart = false): void {
		this.turnOpen = false;
		this.startedMessage = undefined;
		this.turnMessages.length = 0;
		this.drainAtStart = drainAtStart;
		this.failed = failed;
		this.turnIndex = -1;
	}

	private startTurn(): void {
		if (this.turnOpen) return;
		this.turnOpen = true;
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

	async admitStartup(signal: AbortSignal): Promise<void> {
		const generation = this.generation;
		signal.throwIfAborted();
		const startup = this.initial;
		this.initial = [];
		for (const message of startup) {
			const committed = await this.commitMessage(message, signal);
			if (generation.nextTurn[0] === message) generation.nextTurn.shift();
			this.turnMessages.push(committed);
			generation.publishMessage({ type: "message_end", message: committed });
		}
		if (this.drainAtStart) {
			this.drainAtStart = false;
			await this.admitAtStart(signal);
		}
		await this.flushDeferred(signal);
		await generation.writes.flush();
	}

	joinMaintenance(): Promise<unknown> {
		return Promise.allSettled(this.maintenance ? [this.maintenance] : []);
	}

	private ownMaintenance<T>(work: Promise<T>): Promise<T> {
		this.maintenance = work;
		return work;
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
		const system = generation.runSystem ?? generation.system;
		const transcript = await this.prepareTranscript(system, selection?.messages);
		const reason = this.failed ? "retry" : this.requestIndex === 0 ? "user" : "continuation";
		const failed = this.failed;
		const context: Context = { messages: convertToLlm(transcript) };
		this.requestIndex++;
		this.failed = undefined;
		const options: Extract<StreamOptions, { streamMode?: undefined }> = {
			transport: generation.settings.getTransport(),
			...generation.settings.getProviderRetrySettings(),
			thinkingBudgets: generation.settings.getThinkingBudgets(),
			...generation.requestOptions(selected),
			...selection?.options,
			sessionId: generation.session.getSessionId(),
			route: { reason, failed },
			beforeDispatch: async ({ model, thinkingLevel }, request) => {
				signal.throwIfAborted();
				this.lastModel = model;
				this.physicalThinkingLevel = thinkingLevel;
				let sending = request;
				if (await this.ownMaintenance(applyReminder(generation, model.contextWindow, signal)))
					sending = { messages: convertToLlm(await this.prepareTranscript(system, selection?.messages)) };
				const hasContextTransforms =
					generation.extensions.hasHandlers("context") || generation.extensions.hasHandlers("context_with_system");
				const measure = (context: Context) => {
					const estimated = estimateRequestTokens({ messages: context.messages });
					return selection?.messages || hasContextTransforms
						? estimated
						: Math.max(estimated, measureContext(generation, system));
				};
				const settings = generation.settings.getCompactionSettings(model);
				const exceedsBudget = (context: Context) =>
					model.contextWindow > 0 && shouldCompact(measure(context), model.contextWindow, settings);
				const leaf = generation.session.getLeafId();
				if (exceedsBudget(sending) && this.compactionLeaf !== leaf) {
					let compacted: Awaited<ReturnType<typeof runCompaction>>;
					try {
						compacted = await this.ownMaintenance(runCompaction(generation, model, "threshold", signal));
					} catch (error) {
						this.reportObserverError(error);
					}
					this.compactionLeaf = generation.session.getLeafId();
					if (compacted) {
						sending = { messages: convertToLlm(await this.prepareTranscript(system, selection?.messages)) };
						if (exceedsBudget(sending)) throw new Error("Request still exceeds the context budget after compaction");
					}
				}
				signal.throwIfAborted();
				this.exposedTools = new Set(getCurrentTools(sending.messages).map(({ name }) => name));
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

	private prepareTranscript(system: Generation["system"], override?: readonly AgentMessage[]) {
		const messages = requestTranscript(
			system,
			override ?? this.generation.project().messages,
			this.generation.runSystem !== undefined,
		);
		return this.generation.extensions.emitContext(messages);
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
			return committed;
		} catch (error) {
			if (announceStart) this.generation.publishMessage({ type: "message_end", message, uncommitted: true });
			throw error;
		}
	}

	commit: RunHost["commit"] = (message) => {
		// The loop intentionally finalizes completed or cancelled tool exchanges even after abort.
		return this.commitMessage(message);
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
			const finalized = await generation.finalize(candidate);
			if (signal.aborted) return undefined;
			const committed = await generation.queue.admit(reservation, id, () => generation.appendFinalized(finalized));
			if (!committed) return undefined;
			this.startMessage(committed);
			this.started.add(committed);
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
		if (!reservation) return;
		try {
			for (const { id } of reservation.items) {
				const message = await this.commitInput(reservation, id, signal);
				if (message) {
					this.turnMessages.push(message);
					if (!this.publishedEnds.has(message)) this.generation.publishMessage({ type: "message_end", message });
				}
			}
		} finally {
			this.releaseInput(reservation);
		}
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

	async finishTurn(turn: RunTurn, signal: AbortSignal): Promise<"continue" | undefined> {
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
		await this.ownMaintenance(this.flushDeferred(signal));
		const continued = await applyBoundary(
			generation,
			{ type: "turn_end", turnIndex: this.turnIndex, ...turn, messageEntryId, toolResultEntryIds, outcome },
			signal,
		);
		return continued ? "continue" : undefined;
	}

	emit(event: RunEvent): void {
		const generation = this.generation;
		switch (event.type) {
			case "agent_end":
			case "agent_start":
			case "turn_start":
				return;
			case "turn_end":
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
			if (message) this.generation.events.emit({ type: "turn_end", message, toolResults: [] });
			this.turnOpen = false;
		}
		return [...this.turnMessages, ...messages];
	}

	reportObserverError(error: unknown): void {
		this.generation.events.emit({ type: "observer_error", error });
	}
}
