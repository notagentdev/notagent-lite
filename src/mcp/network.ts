import { addAbortListener } from "node:events";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { secureUrl } from "./validation.ts";

export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const listener = addAbortListener(signal, () => reject(signal.reason));
		void work.then(
			(value) => {
				listener[Symbol.dispose]();
				resolve(value);
			},
			(error) => {
				listener[Symbol.dispose]();
				reject(error);
			},
		);
		if (signal.aborted) reject(signal.reason);
	});
}

export function isCredentialHeader(name: string): boolean {
	return /(?:^|[-_])(?:authorization|auth|cookie|key|apikey|token|secret|credential|password|signature)(?:$|[-_])/i.test(
		name,
	);
}

function credentialQuery(url: URL): boolean {
	return [...url.searchParams.keys()].some(isCredentialHeader);
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

async function fetchHeaders(
	fetcher: McpFetch,
	url: URL,
	init: RequestInit,
	signal: AbortSignal,
	allowRedirect: boolean,
): Promise<Response> {
	for (let redirects = 0; ; redirects++) {
		signal.throwIfAborted();
		const response = await untilAborted(fetcher(url, { ...init, redirect: "manual", signal }), signal);
		const location = response.headers.get("location");
		if (!redirectStatuses.has(response.status) || location === null) return response;

		await untilAborted(response.body?.cancel() ?? Promise.resolve(), signal);
		if (!allowRedirect || credentialQuery(url) || !URL.canParse(location, url.href))
			throw new Error("MCP request redirect refused");
		const next = new URL(location, url);
		if (next.origin !== url.origin || next.username || next.password || credentialQuery(next) || redirects >= 5) {
			throw new Error("MCP request redirect refused");
		}
		const method = (init.method ?? "GET").toUpperCase();
		if ((response.status === 303 && method !== "HEAD") || ([301, 302].includes(response.status) && method === "POST")) {
			const headers = new Headers(init.headers);
			for (const header of [
				"content-encoding",
				"content-language",
				"content-location",
				"content-type",
				"content-length",
			])
				headers.delete(header);
			init = { ...init, method: "GET", body: undefined, headers };
		}
		url = next;
	}
}

export function secureFetch(
	fetcher: McpFetch,
	signal?: AbortSignal,
	oauth = false,
	callTimeoutMs = 60_000,
	credentialHeaders: readonly string[] = [],
): McpFetch {
	return async (input, init) => {
		const headers = new Headers(init?.headers);
		const url = new URL(input);
		const credentialed =
			[...headers.keys()].some(isCredentialHeader) ||
			credentialHeaders.some((name) => headers.has(name)) ||
			(oauth && init?.body != null);
		if ((oauth || credentialed || credentialQuery(url)) && !secureUrl(url)) {
			throw new Error("MCP credentials require HTTPS or a loopback HTTP URL");
		}
		const deadline = new AbortController();
		const isPost = init?.method?.toUpperCase() === "POST";
		// POST replies may withhold headers until the RPC completes. GET streams
		// still have a separate deadline to establish the connection.
		const timeout = oauth ? 15_000 : isPost ? Math.max(60_000, callTimeoutMs) : 60_000;
		const timer = setTimeout(
			() => deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
			timeout,
		);
		timer.unref();
		const combined = AbortSignal.any([deadline.signal, ...[signal, init?.signal].filter((value) => value != null)]);
		try {
			const response = await fetchHeaders(fetcher, url, { ...init, headers }, combined, !credentialed);
			if (!oauth) return response;
			return await bufferOAuthResponse(response, combined);
		} finally {
			clearTimeout(timer);
		}
	};
}

async function bufferOAuthResponse(response: Response, signal: AbortSignal): Promise<Response> {
	// OAuth documents are parsed as complete JSON by the client.
	if (!response.body) return response;
	const reader = response.body.getReader();
	const buffers: Buffer[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await untilAborted(reader.read(), signal);
			if (done) break;
			size += value.byteLength;
			if (size > 1024 * 1024) throw new Error("MCP OAuth response exceeds 1 MiB");
			buffers.push(Buffer.from(value));
		}
	} catch (error) {
		void reader.cancel(error).catch(() => signal.aborted);
		throw error;
	} finally {
		reader.releaseLock();
	}
	return new Response(Buffer.concat(buffers), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}
