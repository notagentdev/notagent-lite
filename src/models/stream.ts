import {
	type Api,
	type AssistantMessageEventStream,
	type Context,
	lazyStream,
	type Model,
	type ModelsSimpleStreamOptions,
	normalizeContext,
	type ProviderHeaders,
	type ProviderResponse,
} from "@earendil-works/pi-ai";
import { mergeHeaders } from "./provider.ts";
import { effectiveThinkingLevel } from "./thinking.ts";
import type { ModelRouteReason, ModelRuntime } from "./types.ts";

export const VIRTUAL_MODEL_API = "pi-virtual";

type MaybePromise<T> = T | Promise<T>;

export interface ProviderObservers {
	beforeProviderRequest?(payload: unknown, model: Model<Api>): MaybePromise<unknown>;
	beforeProviderHeaders?(headers: ProviderHeaders): MaybePromise<void>;
	afterProviderResponse?(response: ProviderResponse, model: Model<Api>): MaybePromise<void>;
	providerStreamEvent?(data: unknown, model: Model<Api>): MaybePromise<void>;
}

export interface StreamOptions extends ModelsSimpleStreamOptions {
	route?: {
		reason: ModelRouteReason;
		state?: unknown;
		failed?: Parameters<ModelRuntime["resolveModel"]>[2]["failed"];
	};
}

export function streamSimple(
	runtime: Pick<ModelRuntime, "resolveModel">,
	dispatch: (
		model: Model<Api>,
		context: Context,
		options: ModelsSimpleStreamOptions,
	) => Promise<AssistantMessageEventStream>,
	model: Model<Api>,
	context: Context,
	options: StreamOptions = {},
	observers: ProviderObservers = {},
): AssistantMessageEventStream {
	const { route, ...request } = options;
	return lazyStream(
		model,
		async () => {
			request.signal?.throwIfAborted();
			const thinkingLevel = effectiveThinkingLevel(model, { explicit: request.reasoning });
			const selected =
				model.api === VIRTUAL_MODEL_API
					? await runtime.resolveModel(model, normalizeContext(context).messages, {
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
			const auth = selected.model.provider === model.provider ? { apiKey, env, headers } : {};
			const maxTokens =
				model.api === VIRTUAL_MODEL_API && request.maxTokens && selected.model.maxTokens > 0
					? Math.min(request.maxTokens, selected.model.maxTokens)
					: request.maxTokens;
			return dispatch(selected.model, context, {
				...requestOptions,
				...auth,
				maxTokens,
				reasoning: selected.thinkingLevel === "off" ? undefined : selected.thinkingLevel,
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
				onProviderStreamEvent: onStreamEvent
					? async (data, physical) => {
							await request.onProviderStreamEvent?.(data, physical);
							await onStreamEvent(data, physical);
						}
					: request.onProviderStreamEvent,
			});
		},
		undefined,
		options.signal,
	);
}
