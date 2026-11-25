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

export function secureFetch(fetcher: McpFetch, signal?: AbortSignal, oauth = false): McpFetch {
	return async (input, init) => {
		const headers = new Headers(init?.headers);
		const url = new URL(input);
		if ((oauth || headers.has("authorization")) && !secureUrl(url)) {
			throw new Error("MCP credentials require HTTPS or a loopback HTTP URL");
		}
		const deadline = AbortSignal.timeout(oauth ? 15_000 : 60_000);
		const combined = AbortSignal.any([deadline, ...[signal, init?.signal].filter((value) => value != null)]);
		combined.throwIfAborted();
		const response = await untilAborted(fetcher(url, { ...init, redirect: "error", signal: combined }), combined);
		if (!oauth || !response.body) return response;
		// OAuth documents are parsed as complete JSON by the client.
		const reader = response.body.getReader();
		const buffers: Buffer[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await untilAborted(reader.read(), combined);
				if (done) break;
				size += value.byteLength;
				if (size > 1024 * 1024) throw new Error("MCP OAuth response exceeds 1 MiB");
				buffers.push(Buffer.from(value));
			}
		} catch (error) {
			void reader.cancel(error).catch(() => combined.aborted);
			throw error;
		} finally {
			reader.releaseLock();
		}
		return new Response(Buffer.concat(buffers), { status: response.status, statusText: response.statusText, headers });
	};
}
