import type { SessionEntry } from "../session/index.ts";
import { CODEMODE_STORE_ENTRY_TYPE, type CodemodeStoreEntryData } from "./tool.ts";

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null || !("set" in data) || !("delete" in data)) return false;
	const { set, delete: deleted } = data;
	return (
		typeof set === "object" &&
		set !== null &&
		!Array.isArray(set) &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

export function applyCodemodeStoreWrites(store: Map<string, unknown>, changes: CodemodeStoreEntryData): void {
	for (const key of changes.delete) store.delete(key);
	for (const [key, value] of Object.entries(changes.set)) store.set(key, value);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Map<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE && isStoreEntryData(entry.data)) {
			applyCodemodeStoreWrites(store, entry.data);
		}
	}
	return store;
}
