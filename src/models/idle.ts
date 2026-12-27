import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type FetchFunction,
} from "@earendil-works/pi-ai";

/** How long a request may stay silent. Zero means without end. */
export interface IdleLimits {
	/** Without any response data. Unset leaves Node's own limit in place. */
	dataMs?: number;
	/** Without an event of the model, although the server may still send lines that keep the connection open. */
	eventMs: number;
}

/** The limit that Node's `fetch` has for the response headers and between two pieces of the body. */
const NODE_IDLE_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;

let idleFetch: { ms: number; fetch: FetchFunction } | undefined;

/** A `fetch` with this limit, or undefined when Node's own one has it already. */
export async function fetchWithIdleLimit(ms: number | undefined): Promise<FetchFunction | undefined> {
	if (ms === undefined || ms === NODE_IDLE_MS) return undefined;
	if (idleFetch?.ms !== ms) {
		const { Agent, EnvHttpProxyAgent, fetch } = await import("undici");
		const limits = { headersTimeout: ms, bodyTimeout: ms };
		const dispatcher = process.env.NODE_USE_ENV_PROXY === "1" ? new EnvHttpProxyAgent(limits) : new Agent(limits);
		idleFetch = {
			ms,
			async fetch(input, init) {
				const body = init?.body;
				// Provider requests send JSON to an address. undici does not take Node's own objects for these two.
				if (input instanceof Request || body instanceof FormData) return globalThis.fetch(input, init);
				const response = await fetch(input, { ...init, headers: [...new Headers(init?.headers)], body, dispatcher });
				const { status, statusText, headers } = response;
				return new Response(response.body, { status, statusText, headers: [...headers] });
			},
		};
	}
	return idleFetch?.fetch;
}

/** The time that a provider SDK waits for the response, so that its own shorter limit does not end the request. */
export function responseTimeout({ dataMs }: IdleLimits): number | undefined {
	return dataMs === 0 ? MAX_TIMER_MS : dataMs;
}

/**
 * Ends a stream with an error that can be retried when the model sends nothing for `eventMs` after the response began.
 * `open` gets the signal for the request and a function that reports a raw provider event.
 */
export async function endSilentStream(
	{ eventMs }: IdleLimits,
	signal: AbortSignal | undefined,
	open: (signal: AbortSignal | undefined, active: () => void) => Promise<AssistantMessageEventStream>,
): Promise<AssistantMessageEventStream> {
	if (eventMs === 0) return open(signal, () => undefined);
	const silent = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const source = await open(signal ? AbortSignal.any([signal, silent.signal]) : silent.signal, () => timer?.refresh());
	const target = createAssistantMessageEventStream();
	const expire = (latest: AssistantMessage) => {
		const errorMessage = `Stream timeout: no model output for ${eventMs / 1000} seconds (setting httpIdleTimeoutMs)`;
		target.push({ type: "error", reason: "error", error: { ...latest, stopReason: "error", errorMessage } });
		silent.abort(new Error(errorMessage));
	};
	const forward = async () => {
		for await (const event of source) {
			if (silent.signal.aborted) return;
			clearTimeout(timer);
			if ("partial" in event) timer = setTimeout(expire, Math.min(eventMs, MAX_TIMER_MS), event.partial);
			target.push(event);
		}
		if (!silent.signal.aborted) target.end(await source.result());
	};
	void forward();
	return target;
}
