import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	lazyStream,
	type Model,
	type ModelsApiStreamOptions,
	type ModelsSimpleStreamOptions,
	normalizeContext,
	type ProviderHeaders,
	type ProviderResponse,
} from "@earendil-works/pi-ai";
import { endSilentStream, fetchWithIdleLimit, type IdleLimits, responseTimeout } from "./idle.ts";
import { mergeHeaders, requestBaseUrl } from "./provider.ts";
import { effectiveThinkingLevel, isThinkingLevel } from "./thinking.ts";
import type { ModelRoute, ModelRouteReason } from "./types.ts";

export const VIRTUAL_MODEL_API = "pi-virtual";

type MaybePromise<T> = T | Promise<T>;

export interface ProviderObservers {
	beforeProviderRequest?(payload: unknown, model: Model<Api>): MaybePromise<unknown>;
	beforeProviderHeaders?(headers: ProviderHeaders): MaybePromise<void>;
	afterProviderResponse?(response: ProviderResponse, model: Model<Api>): MaybePromise<void>;
	providerStreamEvent?(data: unknown, model: Model<Api>): MaybePromise<void>;
}

type ApiRequestOptions = ModelsApiStreamOptions<Api>;

export type StreamOptions = (
	| (ModelsSimpleStreamOptions & { streamMode?: undefined })
	| (ApiRequestOptions & { streamMode: "api" })
) & {
	baseUrl?: string;
	idle?: IdleLimits;
	/** Called with the physical destination before dispatch. May replace the context. */
	beforeDispatch?: (route: ModelRoute, context: Context) => MaybePromise<Context | undefined>;
	route?: {
		reason: ModelRouteReason;
		failed?: AssistantMessage;
	};
};

export type ResolveRoute = (
	model: Model<Api>,
	messages: ReturnType<typeof normalizeContext>["messages"],
	options: NonNullable<StreamOptions["route"]> & {
		thinkingLevel: ModelRoute["thinkingLevel"];
		signal?: AbortSignal;
	},
) => Promise<ModelRoute>;

export function dispatchStream(
	resolveRoute: ResolveRoute,
	dispatch: (
		model: Model<Api>,
		context: Context,
		options: ModelsSimpleStreamOptions | ApiRequestOptions,
		mode: "api" | undefined,
	) => Promise<AssistantMessageEventStream>,
	model: Model<Api>,
	context: Context,
	options: StreamOptions = {},
	observers: ProviderObservers = {},
): AssistantMessageEventStream {
	const { route, beforeDispatch, baseUrl, streamMode, idle = { eventMs: 0 }, ...request } = options;
	return lazyStream(
		model,
		async () => {
			request.signal?.throwIfAborted();
			// The agent supplies an undefined reasoning value when thinking is off.
			const reasoning = "reasoning" in request ? (request.reasoning ?? "off") : undefined;
			const thinkingLevel = effectiveThinkingLevel(model, {
				explicit: typeof reasoning === "string" && isThinkingLevel(reasoning) ? reasoning : undefined,
			});
			const selected =
				model.api === VIRTUAL_MODEL_API
					? await resolveRoute(model, normalizeContext(context).messages, {
							...route,
							reason: route?.reason ?? "direct",
							thinkingLevel,
							signal: request.signal,
						})
					: { model, thinkingLevel };
			const onPayload = observers.beforeProviderRequest;
			const onHeaders = observers.beforeProviderHeaders;
			const onResponse = observers.afterProviderResponse;
			const onStreamEvent = observers.providerStreamEvent;
			const { apiKey, env, headers, ...requestOptions } = request;
			// A virtual selection can route to a different account. Its request overrides belong to the selected provider.
			const sameProvider = selected.model.provider === model.provider;
			const auth = sameProvider ? { apiKey, env, headers } : {};
			const endpoint = sameProvider && baseUrl !== undefined ? { [requestBaseUrl]: baseUrl } : {};
			const transcript = (await beforeDispatch?.(selected, context)) ?? context;
			request.signal?.throwIfAborted();
			const maxTokens =
				model.api === VIRTUAL_MODEL_API && selected.model.maxTokens > 0
					? Math.min(request.maxTokens ?? selected.model.maxTokens, selected.model.maxTokens)
					: request.maxTokens;
			const useSimple = model.api === VIRTUAL_MODEL_API || streamMode !== "api";
			// The AWS SDK sends its requests itself and takes no fetch.
			const usesFetch = selected.model.api !== "bedrock-converse-stream";
			const fetch = request.fetch ?? (usesFetch ? await fetchWithIdleLimit(idle.dataMs) : undefined);
			const send = (signal: AbortSignal | undefined, active: () => void) =>
				dispatch(
					selected.model,
					transcript,
					{
						...requestOptions,
						signal,
						fetch,
						timeoutMs: request.timeoutMs ?? responseTimeout(idle),
						...auth,
						...endpoint,
						maxTokens,
						...(useSimple && { reasoning: selected.thinkingLevel === "off" ? undefined : selected.thinkingLevel }),
						onPayload: onPayload
							? async (payload, physical) => {
									const replaced = await request.onPayload?.(payload, physical);
									const input = replaced === undefined ? payload : replaced;
									const observed = await onPayload(input, physical);
									return observed === undefined ? input : observed;
								}
							: request.onPayload,
						transformHeaders: onHeaders
							? async (headers) => {
									const assembled = (await request.transformHeaders?.(headers)) ?? headers;
									const mutable = { ...assembled };
									await onHeaders(mutable);
									return mergeHeaders(mutable);
								}
							: request.transformHeaders,
						onResponse: onResponse
							? async (response, physical) => {
									await request.onResponse?.(response, physical);
									await onResponse(response, physical);
								}
							: request.onResponse,
						onProviderStreamEvent: async (data, physical) => {
							active();
							await request.onProviderStreamEvent?.(data, physical);
							await onStreamEvent?.(data, physical);
						},
					},
					useSimple ? undefined : streamMode,
				);
			return endSilentStream(idle, request.signal, send);
		},
		undefined,
		options.signal,
	);
}

export function simpleToolChoice(value: unknown): ModelsSimpleStreamOptions["toolChoice"] {
	return value === "auto" || value === "none" ? value : undefined;
}
