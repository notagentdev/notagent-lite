import type { CredentialStore } from "@earendil-works/pi-ai";

/** Keep transient keys above the injected store, and wait for OAuth writes that outlive a request. */
export function runtimeCredentials(store: CredentialStore) {
	const keys = new Map<string, string>();
	const pending = new Set<Promise<unknown>>();
	let closed = false;
	const track = <T>(run: () => Promise<T>): Promise<T> => {
		if (closed) return Promise.reject(new Error("Model runtime credentials are closed"));
		const operation = Promise.resolve().then(run);
		pending.add(operation);
		return operation.finally(() => pending.delete(operation));
	};
	const credentials: CredentialStore = {
		read: async (id, options) => {
			options?.signal?.throwIfAborted();
			const key = keys.get(id);
			return key === undefined ? store.read(id, options) : { type: "api_key", key };
		},
		list: async (options) => {
			const entries = await store.list(options);
			return [
				...entries.filter(({ providerId }) => !keys.has(providerId)),
				...Array.from(keys.keys(), (providerId) => ({ providerId, type: "api_key" as const })),
			];
		},
		modify: (id, update, options) => track(() => store.modify(id, update, options)),
		delete: (id, options) => track(() => store.delete(id, options)),
	};
	return {
		credentials,
		keys,
		async close(): Promise<void> {
			closed = true;
			await Promise.allSettled(pending);
		},
	};
}
