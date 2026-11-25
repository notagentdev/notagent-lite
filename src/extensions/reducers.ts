import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type CacheWarmingAction,
	getCurrentSystemMessage,
	type ImageContent,
	type ProviderHeaders,
} from "@earendil-works/pi-ai";
import { buildSystemPrompt, normalizeBuildSystemPromptOptions } from "../resources/index.ts";
import { extensionDeadlineExpired, waitForExtensionHandler } from "./deadline.ts";
import { errorMessage, isRecord } from "./helpers.ts";
import type {
	AgentBeforeSettleEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeAgentStartTrigger,
	BoundaryContextPreview,
	BoundaryResult,
	BuildSystemPromptOptions,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
	ContextEventResult,
	Extension,
	ExtensionContext,
	ExtensionError,
	ExtensionEvent,
	ExtensionRunner,
	InputEventResult,
	InputSource,
	MessageEndEvent,
	MessageEndEventResult,
	ProjectTrustContext,
	ProjectTrustEvent,
	ProjectTrustEventResult,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeCompactResult,
	SessionBeforeForkResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionBoundaryDraft,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
	TurnEndEvent,
	UserBashEvent,
	UserBashEventResult,
} from "./types.ts";

type PolicyResults = {
	project_trust: ProjectTrustEventResult;
	resources_discover: ResourcesDiscoverResult;
	session_before_switch: SessionBeforeSwitchResult;
	session_before_fork: SessionBeforeForkResult;
	session_before_compact: SessionBeforeCompactResult;
	session_before_tree: SessionBeforeTreeResult;
	context: ContextEventResult;
	context_with_system: ContextEventResult;
	cache_warming_decision: CacheWarmingDecisionEventResult;
	before_provider_request: unknown;
	before_agent_start: BeforeAgentStartEventResult;
	agent_before_settle: BoundaryResult;
	turn_end: BoundaryResult;
	message_end: MessageEndEventResult;
	tool_call: ToolCallEventResult;
	tool_result: ToolResultEventResult;
	user_bash: UserBashEventResult;
	input: InputEventResult;
};

type EventType = ExtensionEvent["type"];
type EventFor<K extends EventType> = Extract<ExtensionEvent, { type: K }>;
type ResultFor<K> = K extends keyof PolicyResults ? PolicyResults[K] | undefined : undefined;
type ContextFor<K> = K extends "project_trust" ? ProjectTrustContext : ExtensionContext;
type RegisteredHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];
type OwnedHandler = { path: string; owner: string; handler: RegisteredHandler };
type Reduction = boolean | undefined;
type Reduce<K> = (result: ResultFor<K>, path: string) => Reduction | Promise<Reduction>;
type Reporter = (error: ExtensionError) => void;

function report(reporter: Reporter, extensionPath: string, event: EventType, error: unknown) {
	reporter({
		extensionPath,
		event,
		error: errorMessage(error),
		stack: error instanceof Error ? error.stack : undefined,
	});
}

function snapshot(extensions: readonly Extension[], type: EventType): OwnedHandler[] {
	return extensions.flatMap(({ path, resolvedPath, handlers }) =>
		(handlers.get(type) ?? []).map((handler) => ({ path, owner: resolvedPath, handler })),
	);
}

async function dispatch<K extends EventType>(
	type: K,
	handlers: OwnedHandler[],
	event: () => EventFor<K>,
	context: (owner: string) => ContextFor<K>,
	reduce: Reduce<K>,
	reporter: Reporter,
	assertActive: () => void,
	failClosed = false,
	onHandlerError?: (path: string) => Promise<void>,
) {
	for (const { path, owner, handler } of handlers) {
		assertActive();
		try {
			// Extension.handlers erases event-specific signatures. The public on overloads and
			// the snapshot's event key establish the matching payload, context and result here.
			const result = (await waitForExtensionHandler(() => handler(event(), context(owner)))) as ResultFor<K>;
			assertActive();
			if (await reduce(result, path)) break;
		} catch (error) {
			assertActive();
			report(reporter, path, type, error);
			if (extensionDeadlineExpired()) throw error;
			if (failClosed)
				throw new Error(`Extension "${path}" failed during ${type}: ${errorMessage(error)}`, { cause: error });
			await onHandlerError?.(path);
		}
	}
}

export async function emitProjectTrustEvent(
	loaded: {
		extensions: readonly Extension[];
		runtime: { assertActive(): void };
		openTrustBus?: () => () => void;
	},
	event: ProjectTrustEvent,
	context: ProjectTrustContext,
): Promise<{ result?: ProjectTrustEventResult; errors: ExtensionError[] }> {
	let active = true;
	const check = () => {
		if (!active) throw new Error("The project trust context is no longer active.");
		loaded.runtime.assertActive();
	};
	const guarded: ProjectTrustContext = {
		get cwd() {
			check();
			return context.cwd;
		},
		get mode() {
			check();
			return context.mode;
		},
		get hasUI() {
			check();
			return context.hasUI;
		},
		get ui() {
			check();
			const ui: ProjectTrustContext["ui"] = {
				select: (...args) => {
					check();
					return context.ui.select(...args);
				},
				confirm: (...args) => {
					check();
					return context.ui.confirm(...args);
				},
				input: (...args) => {
					check();
					return context.ui.input(...args);
				},
				notify: (...args) => {
					check();
					return context.ui.notify(...args);
				},
			};
			return ui;
		},
	};
	const errors: ExtensionError[] = [];
	let result: ProjectTrustEventResult | undefined;
	const closeTrustBus = loaded.openTrustBus?.();
	try {
		await dispatch(
			"project_trust",
			snapshot(loaded.extensions, "project_trust"),
			() => event,
			() => guarded,
			(next) => {
				if (next?.trusted !== "yes" && next?.trusted !== "no") return;
				result = next;
				return true;
			},
			(error) => errors.push(error),
			check,
		);
	} finally {
		active = false;
		closeTrustBus?.();
	}
	return { result, errors };
}

function sameMessages(left: AgentMessage[], right: AgentMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

export function isUserBashEventResult(value: unknown): value is UserBashEventResult {
	if (!isRecord(value)) return false;
	const { operations, result } = value;
	if (operations !== undefined)
		return result === undefined && isRecord(operations) && typeof operations.exec === "function";
	return (
		isRecord(result) &&
		typeof result.output === "string" &&
		"exitCode" in result &&
		(result.exitCode === undefined || typeof result.exitCode === "number") &&
		typeof result.cancelled === "boolean" &&
		typeof result.truncated === "boolean" &&
		(result.fullOutputPath === undefined || typeof result.fullOutputPath === "string") &&
		(result.fullOutputError === undefined || typeof result.fullOutputError === "string")
	);
}

type SessionPolicyType = Extract<keyof PolicyResults, `session_before_${string}`>;
type NotifyType = Exclude<EventType, keyof PolicyResults | "before_provider_headers">;
type RunnerEmitEvent = EventFor<NotifyType | SessionPolicyType>;

type BoundaryBaseEvent =
	| Omit<TurnEndEvent, "entries" | "continue" | "context">
	| Omit<AgentBeforeSettleEvent, "entries" | "continue" | "context">;

export function createEventReducers(
	extensions: readonly Extension[],
	createContext: (owner?: string) => ExtensionContext,
	reporter: Reporter,
	assertActive: () => void,
	ownContext: (context: ExtensionContext, owner: string) => ExtensionContext,
	runInScope: <T>(run: () => T) => T,
) {
	function run<K extends Exclude<EventType, "project_trust">>(
		type: K,
		event: () => EventFor<K>,
		reduce: Reduce<K>,
		options?: {
			ctx?: ExtensionContext;
			handlers?: OwnedHandler[];
			failClosed?: boolean;
			onHandlerError?: (path: string) => Promise<void>;
		},
	) {
		assertActive();
		const handlers = options?.handlers ?? snapshot(extensions, type);
		return runInScope(() =>
			dispatch<K>(
				type,
				handlers,
				event,
				(owner) => (options?.ctx ? ownContext(options.ctx, owner) : createContext(owner)) as ContextFor<K>,
				reduce,
				reporter,
				assertActive,
				options?.failClosed,
				options?.onHandlerError,
			),
		);
	}

	async function sessionPolicy<K extends SessionPolicyType>(
		type: K,
		event: EventFor<K>,
	): Promise<PolicyResults[K] | undefined> {
		let result: PolicyResults[K] | undefined;
		await run(
			type,
			() => event,
			(next) => {
				if (!isRecord(next)) return;
				result = { ...result, ...next } as PolicyResults[K];
				return next.cancel === true;
			},
		);
		return result;
	}

	return {
		emit: (async (event: RunnerEmitEvent) => {
			let result: PolicyResults[SessionPolicyType] | undefined;
			switch (event.type) {
				case "session_before_switch":
					result = await sessionPolicy(event.type, event);
					break;
				case "session_before_fork":
					result = await sessionPolicy(event.type, event);
					break;
				case "session_before_compact":
					result = await sessionPolicy(event.type, event);
					break;
				case "session_before_tree":
					result = await sessionPolicy(event.type, event);
					break;
				default:
					await run(
						event.type,
						() => event,
						() => undefined,
					);
			}
			return result;
		}) as ExtensionRunner["emit"],

		async emitBoundary(
			baseEvent: BoundaryBaseEvent,
			buildContext: (entries: SessionBoundaryDraft[]) => BoundaryContextPreview | Promise<BoundaryContextPreview>,
		) {
			assertActive();
			const handlers = snapshot(extensions, baseEvent.type);
			let entries: SessionBoundaryDraft[] = [];
			let shouldContinue = false;
			let context = await buildContext(entries);
			let valid = true;
			const validate = async (path: string) => {
				try {
					context = await buildContext(entries);
					valid = true;
				} catch (error) {
					valid = false;
					report(
						reporter,
						path,
						baseEvent.type,
						new Error(`Invalid boundary entries: ${errorMessage(error)}`, { cause: error }),
					);
				}
			};
			await run(
				baseEvent.type,
				() => ({ ...baseEvent, entries, continue: shouldContinue, context }),
				async (next, path) => {
					if (next?.entries !== undefined) entries = next.entries;
					if (typeof next?.continue === "boolean") shouldContinue = next.continue;
					await validate(path);
				},
				{ handlers, onHandlerError: validate },
			);

			return valid
				? { entries, continue: shouldContinue, context, valid }
				: { entries: [], continue: false, context, valid };
		},

		async emitCacheWarmingDecision(event: CacheWarmingDecisionEvent): Promise<CacheWarmingAction> {
			let action = event.action;
			await run(
				event.type,
				() => event,
				(result) => {
					if (result?.action === "warm" || result?.action === "stop") action = result.action;
				},
			);
			return action;
		},

		async emitMessageEnd(event: MessageEndEvent): Promise<AgentMessage | undefined> {
			let replacement: AgentMessage | undefined;
			const role = event.message.role;
			await run(
				event.type,
				() => ({ ...event, message: replacement ?? event.message }),
				(result) => {
					if (!result?.message) return;
					if (result.message.role !== role)
						throw new Error("message_end handlers must return a message with the same role");
					replacement = result.message;
				},
			);
			return replacement;
		},

		async emitToolResult(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
			let current = { ...event };
			const changes: ToolResultEventResult = {};
			await run(
				event.type,
				() => current,
				(result) => {
					if (typeof result !== "object" || result === null || Array.isArray(result)) return;
					const patch: ToolResultEventResult = {};
					if (result.content !== undefined) patch.content = result.content;
					if (Object.hasOwn(result, "details")) patch.details = result.details;
					if (Object.hasOwn(result, "structuredContent") || result.content !== undefined)
						patch.structuredContent = result.structuredContent;
					if (typeof result.isError === "boolean") patch.isError = result.isError;
					if (Object.hasOwn(result, "usage")) patch.usage = result.usage;
					Object.assign(changes, patch);
					current = { ...current, ...patch } as ToolResultEvent;
					if (Object.hasOwn(patch, "structuredContent") && patch.structuredContent === undefined)
						delete current.structuredContent;
					if (Object.hasOwn(patch, "usage") && patch.usage === undefined) delete current.usage;
				},
			);
			return Object.keys(changes).length ? changes : undefined;
		},

		async emitToolCall(event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
			let result: ToolCallEventResult | undefined;
			await run(
				event.type,
				() => event,
				(next) => {
					if (!isRecord(next)) return;
					result = next;
					return result.block === true;
				},
				{ failClosed: true },
			);
			return result;
		},

		async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
			let result: UserBashEventResult | undefined;
			await run(
				event.type,
				() => event,
				(next) => {
					if (next === undefined) return;
					if (!isUserBashEventResult(next)) {
						throw new Error("Invalid user_bash handler result: expected one valid { operations } or { result } object");
					}
					result = next;
					return true;
				},
				{ failClosed: true },
			);
			return result;
		},

		async emitContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
			assertActive();
			const contextHandlers = snapshot(extensions, "context");
			const systemHandlers = snapshot(extensions, "context_with_system");
			if (!contextHandlers.length && !systemHandlers.length) return messages;
			let current = structuredClone(messages);
			const ctx = createContext();
			let visible: AgentMessage[] = [];
			let initial: AgentMessage[] = [];
			await run(
				"context",
				() => {
					visible = current.filter((message) => message.role !== "system");
					initial = visible.slice();
					return { type: "context", messages: visible };
				},
				(result) => {
					const returned = result?.messages ?? visible;
					if (!Array.isArray(returned)) throw new Error("context handlers must return a messages array");
					if (sameMessages(initial, returned)) return;
					const system = getCurrentSystemMessage(current);
					current = system ? [system, ...returned] : returned;
				},
				{ ctx, handlers: contextHandlers },
			);
			let hadSystem = false;
			await run(
				"context_with_system",
				() => {
					hadSystem = current[0]?.role === "system";
					return { type: "context_with_system", messages: current };
				},
				(result) => {
					if (result?.messages !== undefined) {
						if (!Array.isArray(result.messages))
							throw new Error("context_with_system handlers must return a messages array");
						current = result.messages;
					}
					if (hadSystem && current[0]?.role !== "system") throw new Error("Handler removed the leading system message");
				},
				{ ctx, handlers: systemHandlers },
			);
			return current;
		},

		async emitBeforeProviderRequest(payload: unknown): Promise<unknown> {
			await run(
				"before_provider_request",
				() => ({ type: "before_provider_request", payload }),
				(result) => {
					if (result !== undefined) payload = result;
				},
			);
			return payload;
		},

		async emitBeforeProviderHeaders(headers: ProviderHeaders): Promise<ProviderHeaders> {
			await run(
				"before_provider_headers",
				() => ({ type: "before_provider_headers", headers }),
				() => undefined,
			);
			return headers;
		},

		async emitBeforeAgentStart(trigger: BeforeAgentStartTrigger, options: BuildSystemPromptOptions) {
			const systemPromptOptions = normalizeBuildSystemPromptOptions(options);
			const render = () => {
				assertActive();
				return buildSystemPrompt(systemPromptOptions);
			};
			const ctx = Object.assign(createContext(), { getSystemPrompt: render });
			const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
			await run(
				"before_agent_start",
				(): BeforeAgentStartEvent => ({
					...trigger,
					type: "before_agent_start",
					systemPromptOptions,
					get systemPrompt() {
						return render();
					},
				}),
				(result) => {
					if (result?.message) messages.push(result.message);
					if (typeof result?.systemPrompt === "string") systemPromptOptions.forceSystemPrompt = result.systemPrompt;
				},
				{ ctx },
			);
			return { messages, systemPromptOptions };
		},

		async emitResourcesDiscover(cwd: string, reason: ResourcesDiscoverEvent["reason"]) {
			type OwnedPath = { path: string; extensionPath: string };
			const paths: Record<keyof ResourcesDiscoverResult, OwnedPath[]> = {
				skillPaths: [],
				promptPaths: [],
				themePaths: [],
			};
			await run(
				"resources_discover",
				() => ({ type: "resources_discover", cwd, reason }),
				(result, extensionPath) => {
					for (const key of ["skillPaths", "promptPaths", "themePaths"] as const) {
						const values = result?.[key];
						if (values === undefined) continue;
						if (!Array.isArray(values) || values.some((path) => typeof path !== "string")) {
							throw new Error(`Invalid ${key} from resources_discover handler`);
						}
						paths[key].push(...values.map((path) => ({ path, extensionPath })));
					}
				},
			);
			return paths;
		},

		async emitInput(
			text: string,
			images: ImageContent[] | undefined,
			source: InputSource,
			streamingBehavior?: "steer" | "followUp",
		): Promise<InputEventResult> {
			let currentText = text;
			let currentImages = images;
			let handled = false;
			await run(
				"input",
				() => ({ type: "input", text: currentText, images: currentImages, source, streamingBehavior }),
				(result) => {
					if (result?.action === "handled") {
						handled = true;
						return true;
					}
					if (result?.action === "transform" && typeof result.text === "string") {
						currentText = result.text;
						currentImages = result.images ?? currentImages;
					}
				},
			);
			if (handled) return { action: "handled" };
			return currentText !== text || currentImages !== images
				? { action: "transform", text: currentText, images: currentImages }
				: { action: "continue" };
		},
	};
}
