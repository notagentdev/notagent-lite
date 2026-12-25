import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { InputKind } from "../agent/index.ts";
import { shouldCompact } from "../compaction/index.ts";
import type { BeforeAgentStartTrigger, InputSource, SendMessageOptions } from "../extensions/index.ts";
import { VIRTUAL_MODEL_API } from "../models/index.ts";
import { expandPromptTemplate, expandSkillCommand } from "../resources/index.ts";
import type { CustomMessage } from "../session/index.ts";
import { TASK_NOTIFICATION_TYPE } from "../tools/index.ts";
import { type Expansion, HOOK_CONTEXT_TYPE, hookContext } from "./claude-hooks.ts";
import { runCompaction } from "./compaction-control.ts";
import type { CreateSessionRuntimeOptions } from "./create.ts";
import { measureContext } from "./fold-host.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import type { PromptOptions, QueuedInputDisposition } from "./types.ts";

type CustomContent = Pick<CustomMessage, "customType" | "content" | "display" | "details">;
type IdleOffer = { message: CustomContent; signal?: AbortSignal };
type RunInput = Extract<AgentMessage, { role: "user" | "custom" }>;

/** A queued message that the user did not write: the result of a background task or of a background hook. */
export function isNotice(message: AgentMessage): boolean {
	return (
		message.role === "custom" &&
		(message.customType === TASK_NOTIFICATION_TYPE || message.customType === HOOK_CONTEXT_TYPE)
	);
}

function customMessage(message: CustomContent): CustomMessage {
	return { ...message, role: "custom", content: message.content ?? [], timestamp: Date.now() };
}

function userMessage(text: string, images?: ImageContent[]): RunInput {
	return { role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() };
}

interface PreparedInput {
	text: string;
	/** The prompt before templates and skill commands were expanded. */
	typed: string;
	expansion?: Expansion;
	images?: ImageContent[];
}

export type PromptPreflight = (generation: Generation, signal: AbortSignal) => Promise<AgentMessage[] | undefined>;
interface InputPorts {
	current: () => Generation;
	checkActive: () => void;
	isIdle: () => boolean;
	run: (work: PromptPreflight) => Promise<void>;
	drain: (generation: Generation) => boolean;
	beforePrompt: (generation: Generation, signal: AbortSignal) => Promise<void>;
}

export class PromptInput {
	private readonly ports: InputPorts;
	private readonly options: CreateSessionRuntimeOptions;
	private readonly admitting = new WeakMap<Generation, number>();
	private readonly idleOffers = new WeakMap<Generation, IdleOffer[]>();
	private commandLifetime = new AbortController();

	constructor(ports: InputPorts, options: CreateSessionRuntimeOptions) {
		this.ports = ports;
		this.options = options;
	}

	abortCommands(): void {
		this.commandLifetime.abort();
		this.commandLifetime = new AbortController();
	}

	private command(text: string) {
		const match = /^\/([^\s]+)(?:\s+(.*))?$/s.exec(text);
		const name = match?.[1];
		const command = name ? this.ports.current().extensions.getCommand(name) : undefined;
		return command ? { command, args: match?.[2] ?? "" } : undefined;
	}

	private async expand(generation: Generation, text: string): Promise<Pick<PreparedInput, "text" | "expansion">> {
		const { prompts } = generation.resources.getPrompts();
		const { skills } = generation.resources.getSkills();
		const template = expandPromptTemplate(text, prompts);
		const expanded = generation.settings.getEnableSkillCommands()
			? await expandSkillCommand(template, skills)
			: template;
		const [, command, args = ""] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
		if (command === undefined || expanded === text) return { text: expanded };
		const skill = command.startsWith("skill:")
			? skills.find(({ name }) => name === command.slice("skill:".length))
			: undefined;
		const source = (skill ?? prompts.find(({ name }) => name === command))?.sourceInfo;
		return {
			text: expanded,
			expansion: {
				name: skill?.name ?? command,
				args,
				source: source?.origin === "package" ? "plugin" : (source?.scope ?? "user"),
				skill,
			},
		};
	}

	private async input(
		generation: Generation,
		text: string,
		options: PromptOptions,
		signal?: AbortSignal,
	): Promise<PreparedInput | undefined> {
		const { images, source = "interactive", streamingBehavior, expandPromptTemplates = true } = options;
		const result = await awaitPolicy(
			() => generation.extensions.emitInput(text, images, source, streamingBehavior),
			signal,
		);
		if (result.action === "handled") return undefined;
		const body = result.action === "transform" ? result.text : text;
		return {
			...(expandPromptTemplates ? await this.expand(generation, body) : { text: body }),
			typed: body,
			images: result.action === "transform" ? (result.images ?? images) : images,
		};
	}

	prompt = async (text: string, options: PromptOptions = {}): Promise<void> => {
		this.ports.checkActive();
		const command = options.expandPromptTemplates !== false ? this.command(text) : undefined;
		if (command) {
			const generation = this.ports.current();
			const runner = generation.extensions;
			await awaitPolicy(
				() => runner.runInScope(() => command.command.handler(command.args, runner.createCommandContext())),
				this.commandLifetime.signal,
				{
					finishAfterAbort: true,
					onTimeout: (error) =>
						runner.emitError({
							extensionPath: command.command.sourceInfo.path,
							event: "command",
							error: error.message,
						}),
				},
			);
			options.preflightResult?.("handled");
			return;
		}
		if (this.ports.current().machine.phase !== "idle") {
			const disposition = await this.enqueue(text, options);
			options.preflightResult?.(disposition);
			return;
		}
		await this.ports.run(async (generation, signal) => {
			const input = await this.input(generation, text, options, signal);
			signal.throwIfAborted();
			if (!input) {
				options.preflightResult?.("handled");
				return;
			}
			return this.preflight(
				generation,
				userMessage(input.text, input.images),
				{ messageType: "user", prompt: input.text, images: input.images },
				signal,
				options.preflightResult,
				input,
			);
		});
	};

	private async enqueue(text: string, options: PromptOptions): Promise<QueuedInputDisposition> {
		const generation = this.ports.current();
		const count = this.admitting.get(generation) ?? 0;
		this.admitting.set(generation, count + 1);
		try {
			return await this.admitQueued(generation, text, options);
		} finally {
			const pending = this.admitting.get(generation) ?? 1;
			if (pending === 1) {
				this.admitting.delete(generation);
				this.retryIdleOffer(generation);
			} else this.admitting.set(generation, pending - 1);
		}
	}

	private async admitQueued(
		generation: Generation,
		text: string,
		options: PromptOptions,
	): Promise<QueuedInputDisposition> {
		const signal = generation.signal;
		const input = await this.input(generation, text, options, signal);
		if (!input) return "handled";
		if (generation !== this.ports.current() || !generation.acceptActions)
			throw new Error("Input belongs to an inactive session");
		const kind = options.streamingBehavior;
		if (!kind) throw new Error("Delivery mode is required during agent activity");
		const message = userMessage(input.text, input.images);
		const context = await submit(generation, input, signal);
		this.ports.checkActive();
		if (generation !== this.ports.current() || !generation.acceptActions)
			throw new Error("Input belongs to an inactive session");
		if (context) generation.queuedContext.set(message, context);
		generation.queue.enqueue(kind, message);
		generation.observeHook(
			{
				event: "UserPromptQueued",
				prompt: input.text,
				queue: kind === "steer" ? "steer" : "follow_up",
				image_count: input.images?.length ?? 0,
				queue_length: generation.queue.pendingCount,
			},
			signal,
		);
		// An input policy can finish after the activity settles.
		if (signal && !signal.aborted) this.ports.drain(generation);
		return "queued";
	}

	steer = (text: string, images?: ImageContent[], options?: { source?: InputSource }) => {
		return this.queueUser("steer", text, images, options?.source);
	};

	followUp = (text: string, images?: ImageContent[], options?: { source?: InputSource }) => {
		return this.queueUser("followUp", text, images, options?.source);
	};

	private queueUser(kind: InputKind, text: string, images?: ImageContent[], source?: InputSource) {
		this.ports.checkActive();
		if (this.command(text)) throw new Error("Extension commands cannot be queued");
		return this.enqueue(text, { images, source, streamingBehavior: kind });
	}

	sendUserMessage = async (
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: InputKind; expandPromptTemplates?: boolean },
	) => {
		const text =
			typeof content === "string"
				? content
				: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		const images = typeof content === "string" ? undefined : content.filter((part) => part.type === "image");
		await this.prompt(text, {
			images,
			source: "extension",
			streamingBehavior: options?.deliverAs,
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
		});
	};

	sendCustomMessage = async (message: CustomContent, options?: SendMessageOptions): Promise<void> => {
		this.ports.checkActive();
		const generation = this.ports.current();
		if (options?.onlyIfIdle) {
			if (!options.triggerTurn || options.deliverAs === "nextTurn" || options.deliverAs === "beforeNextRequest")
				throw new Error("onlyIfIdle requires triggerTurn with immediate delivery");
			if (
				options.deliverAs === "followUp" &&
				options.onlyIfIdle === true &&
				message.customType === TASK_NOTIFICATION_TYPE
			) {
				// The existing follow-up queue owns admission in either case. Only an idle
				// runtime may start a drain; otherwise the current run claims the notice.
				generation.queue.enqueue("followUp", customMessage(message));
				this.retryIdleOffer(generation);
				return;
			}
			if (generation.starting || generation.beforeNextRequest) return;
			const signal = typeof options.onlyIfIdle === "boolean" ? undefined : options.onlyIfIdle;
			if (signal?.aborted) return;
			const offers = this.idleOffers.get(generation) ?? [];
			const offer = { message, signal };
			offers.push(offer);
			this.idleOffers.set(generation, offers);
			await this.startIdleOffer(generation);
			return;
		}
		const custom = customMessage(message);
		if (options?.deliverAs === "beforeNextRequest") {
			generation.beforeNextRequest?.push(custom);
		} else if (options?.deliverAs === "nextTurn") {
			generation.nextTurn.push(custom);
		} else if (this.ports.current().machine.phase !== "idle") {
			if (options?.triggerTurn === false) generation.deferred.push(custom);
			else generation.queue.enqueue(options?.deliverAs ?? "steer", custom);
		} else if (options?.triggerTurn) {
			await this.ports.run((current, signal) =>
				this.preflight(current, custom, { messageType: "custom", message: custom }, signal),
			);
		} else {
			await generation.commit(custom, { announce: true, recover: true });
		}
	};

	cancelIdleOffer(generation: Generation): void {
		this.idleOffers.delete(generation);
	}

	retryIdleOffer(generation: Generation, retryTasks = true): void {
		if (
			retryTasks &&
			this.ports.isIdle() &&
			!this.admitting.has(generation) &&
			generation.queue.snapshot().some(({ message }) => isNotice(message)) &&
			this.ports.drain(generation)
		)
			return;
		if (this.idleOffers.has(generation)) generation.detach(this.startIdleOffer(generation));
	}

	private async startIdleOffer(generation: Generation): Promise<void> {
		if (
			generation !== this.ports.current() ||
			!generation.acceptActions ||
			!this.ports.isIdle() ||
			generation.queue.pendingCount ||
			this.admitting.has(generation)
		)
			return;
		const offers = this.idleOffers.get(generation);
		let offer = offers?.shift();
		while (offer?.signal?.aborted) offer = offers?.shift();
		if (!offers?.length) this.idleOffers.delete(generation);
		if (!offer) return;
		const { message, signal: cancellation } = offer;
		const custom = customMessage(message);
		await this.ports.run(async (current, signal) => {
			if (cancellation?.aborted) return;
			const initial = await this.preflight(current, custom, { messageType: "custom", message: custom }, signal);
			return cancellation?.aborted ? undefined : initial;
		});
	}

	drainPreflight: PromptPreflight = (generation, signal) => this.preflight(generation, undefined, undefined, signal);

	private async preflight(
		generation: Generation,
		input: RunInput | undefined,
		trigger: BeforeAgentStartTrigger | undefined,
		signal: AbortSignal,
		disposition?: PromptOptions["preflightResult"],
		typed?: PreparedInput,
	): Promise<AgentMessage[] | undefined> {
		await this.ports.beforePrompt(generation, signal);
		generation.applyPendingFolding();
		signal.throwIfAborted();
		if (!trigger && !generation.queue.pendingCount) return;
		const model = generation.model;
		if (!model && !this.options.prepareRequest) throw new Error("No model selected");
		if (model && model.api !== VIRTUAL_MODEL_API) {
			const { apiKey, env } = generation.requestOptions(model);
			const auth = await generation.models.getAuth(model, { signal, apiKey, env });
			signal.throwIfAborted();
			if (!auth && !apiKey && generation.models.getCompatibilityRequestConfig(model).authHeader)
				throw new Error(`No API key found for "${model.provider}"`);
		}
		if (!trigger && !generation.queue.pendingCount) return;
		const context = typed ? await submit(generation, typed, signal) : undefined;
		await generation.prepareModelRequests(signal);
		if (
			model &&
			model.api !== VIRTUAL_MODEL_API &&
			model.contextWindow > 0 &&
			shouldCompact(measureContext(generation), model.contextWindow, generation.settings.getCompactionSettings(model))
		) {
			const controller = new AbortController();
			try {
				await runCompaction(generation, model, "threshold", signal, undefined, controller);
			} catch (error) {
				generation.events.emit({ type: "observer_error", error });
			}
			signal.throwIfAborted();
			if (controller.signal.aborted) {
				generation.pausedQueue = true;
				if (input) {
					if (context) generation.queuedContext.set(input, context);
					generation.queue.enqueue("followUp", input);
				}
				disposition?.("queued");
				return;
			}
		}
		const additional: AgentMessage[] = context ? [context] : [];
		if (trigger && generation.extensions.hasHandlers("before_agent_start")) {
			const base = generation.systemOptions;
			const result = await awaitPolicy(() => generation.extensions.emitBeforeAgentStart(trigger, base), signal);
			signal.throwIfAborted();
			const selectedBefore = base.selectedTools ?? [];
			const selected = result.systemPromptOptions.selectedTools;
			if (selected.length !== selectedBefore.length || selected.some((name, index) => name !== selectedBefore[index])) {
				generation.catalog.setActive(selected);
				generation.rebuildSystem();
			}
			generation.runSystemOptions = result.systemPromptOptions;
			additional.push(...result.messages.map(customMessage));
		}
		if (trigger) generation.lastRunSystemOptions = generation.runSystemOptions;
		else generation.runSystemOptions = generation.lastRunSystemOptions;
		disposition?.("started");
		return [...(input ? [input] : []), ...generation.nextTurn, ...additional];
	}
}

async function submit(
	generation: Generation,
	input: PreparedInput,
	signal?: AbortSignal,
): Promise<CustomMessage | undefined> {
	signal?.throwIfAborted();
	const result = await generation.hook({ event: "UserPromptSubmit", prompt: input.text }, signal);
	signal?.throwIfAborted();
	if (result?.status === "cancelled") throw new Error("Prompt hook was cancelled");
	if (result?.decision === "deny") throw new Error(result.reason);
	const native = result?.context ? [{ type: "text" as const, text: result.context }] : [];
	const texts = await generation.claude.submitPrompt(input, signal);
	const content = [...native, ...hookContext(texts).content];
	return content.length ? customMessage({ customType: HOOK_CONTEXT_TYPE, content, display: false }) : undefined;
}
