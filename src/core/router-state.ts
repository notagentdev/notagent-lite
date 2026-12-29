import { isDeepStrictEqual } from "node:util";
import { deserialize, serialize } from "node:v8";
import { VIRTUAL_MODEL_STATE_ENTRY, type VirtualModelStateData } from "../models/index.ts";
import type { SessionManager } from "../session/index.ts";

type Checkpoint = { leaf: string | null; data?: VirtualModelStateData };
const checkpoints = new WeakMap<ReturnType<SessionManager["getHeader"]>, Map<string, Checkpoint>>();
// Values such as functions and class instances only exist while their journal entry is live.
const live = new WeakMap<VirtualModelStateData, unknown>();

/** Keep the original JSON representation for ordinary states, including old session files. */
function encode(provider: string, modelId: string, state: unknown): VirtualModelStateData {
	try {
		const plain = JSON.parse(JSON.stringify(state));
		if (isDeepStrictEqual(plain, state)) return { provider, modelId, state: plain };
	} catch {
		// BigInts and cycles cannot pass through JSON.
	}
	try {
		const bytes = serialize(state);
		// Structured serialization may discard a custom prototype or a symbol property.
		if (isDeepStrictEqual(deserialize(bytes), state))
			return { provider, modelId, stateEncoding: "v8", state: bytes.toString("base64") };
	} catch {
		// An extension may return a value that cannot be serialized at all.
	}
	return { provider, modelId, stateEncoding: "runtime", state: null };
}

/** Give each route a fresh copy. A router may mutate its input before returning it. */
export function readRouterState(data: VirtualModelStateData | undefined): unknown {
	if (!data) return undefined;
	if (data.stateEncoding === undefined) return structuredClone(data.state);
	if (data.stateEncoding === "runtime") return live.get(data);
	if (data.stateEncoding === "v8" && typeof data.state === "string") {
		try {
			return deserialize(Buffer.from(data.state, "base64"));
		} catch {
			// A damaged or incompatible checkpoint must not prevent dispatch.
		}
	}
	return undefined;
}

/** A cached value is valid only if the previous leaf is still an ancestor. Cache misses as well as hits. */
export function routerCheckpoint(session: SessionManager, provider: string, modelId: string) {
	const header = session.getHeader();
	let cache = checkpoints.get(header);
	if (!cache) {
		cache = new Map();
		checkpoints.set(header, cache);
	}
	const key = JSON.stringify([provider, modelId]);
	const cached = cache.get(key);
	const leaf = session.getLeafId();
	let data: VirtualModelStateData | undefined;
	for (let id = leaf; id !== null; ) {
		if (id === cached?.leaf) {
			data = cached.data;
			break;
		}
		const entry = session.getEntry(id);
		if (!entry) break;
		id = entry.parentId;
		if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
		const candidate = entry.data as VirtualModelStateData | undefined;
		if (candidate?.provider === provider && candidate.modelId === modelId && "state" in candidate) {
			data = candidate;
			break;
		}
	}
	cache.set(key, { leaf, data });
	return data;
}

export function changedRouterState(
	previous: VirtualModelStateData | undefined,
	provider: string,
	modelId: string,
	state: unknown,
): VirtualModelStateData | undefined {
	if (state === undefined) return undefined;
	const data = encode(provider, modelId, state);
	if (data.stateEncoding === "runtime") {
		if (previous && Object.is(live.get(previous), state)) return undefined;
	} else if (isDeepStrictEqual(data, previous)) return undefined;
	return data;
}

export async function appendRouterState(session: SessionManager, data: VirtualModelStateData, state: unknown) {
	const id = await session.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data);
	if (data.stateEncoding === "runtime") {
		const entry = session.getEntry(id);
		if (entry?.type === "custom") live.set(entry.data as VirtualModelStateData, state);
	}
	return id;
}
