import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { applySessionSettings, sessionEntryToContextMessages, ToolPairing } from "./projection.ts";
import { deepFreeze } from "./tree.ts";
import type { SessionEntry, SessionProjection } from "./types.ts";

/**
 * Capture a read-only array prefix without copying it. The backing array only grows, so earlier
 * provider requests keep their original length and values while the cache takes incremental appends.
 */
function arrayPrefix<T>(source: T[]): T[] {
	const limit = source.length;
	const indexOf = (key: PropertyKey): number | undefined => {
		if (typeof key !== "string") return undefined;
		const index = Number(key);
		return Number.isInteger(index) && index >= 0 && index < limit && String(index) === key ? index : undefined;
	};
	return new Proxy<T[]>([], {
		get(target, key, receiver) {
			if (key === "length") return limit;
			const index = indexOf(key);
			return index === undefined ? Reflect.get(target, key, receiver) : source[index];
		},
		has(target, key) {
			return indexOf(key) !== undefined || Reflect.has(target, key);
		},
		getOwnPropertyDescriptor(target, key) {
			if (key === "length") return { value: limit, writable: true, enumerable: false, configurable: false };
			const index = indexOf(key);
			return index === undefined
				? Reflect.getOwnPropertyDescriptor(target, key)
				: { configurable: true, enumerable: true, writable: false, value: source[index] };
		},
		ownKeys() {
			return [...Array.from({ length: limit }, (value, index) => String(index)), "length"];
		},
		set: () => false,
		deleteProperty: () => false,
		defineProperty: () => false,
		setPrototypeOf: () => false,
		preventExtensions: () => false,
	});
}

export class ProjectionCache {
	private readonly projection: SessionProjection;
	private readonly contextEntries: SessionEntry[];
	private readonly pairing = new ToolPairing();
	private snapshot: SessionProjection | undefined;
	private entrySnapshot: SessionEntry[] | undefined;
	private messageSnapshot: AgentMessage[] | undefined;

	constructor(projection: SessionProjection) {
		this.projection = projection;
		this.contextEntries = projection.entries.map((projected) => {
			const { sourceEntry, messages } = Object.freeze(projected);
			deepFreeze(messages);
			for (const message of messages) this.pairing.accept(message, sourceEntry.id);
			return sourceEntry;
		});
	}

	check(entry: SessionEntry): void {
		for (const message of sessionEntryToContextMessages(entry)) {
			this.pairing.check(message, entry.id);
		}
	}

	append(entry: SessionEntry): void {
		const messages = deepFreeze(sessionEntryToContextMessages(entry));
		for (const message of messages) this.pairing.accept(message, entry.id);
		this.contextEntries.push(entry);
		this.projection.entries.push(Object.freeze({ sourceEntry: entry, messages }));
		if (messages.length > 0) {
			this.projection.messages.push(...messages);
			this.messageSnapshot = undefined;
		}
		applySessionSettings(this.projection, entry);
		this.snapshot = undefined;
		this.entrySnapshot = undefined;
	}

	getProjection(): SessionProjection {
		this.messageSnapshot ??= arrayPrefix(this.projection.messages);
		this.snapshot ??= Object.freeze({
			...this.projection,
			entries: arrayPrefix(this.projection.entries),
			messages: this.messageSnapshot,
			model: deepFreeze(this.projection.model),
		});
		return this.snapshot;
	}

	getContextEntries(): SessionEntry[] {
		this.entrySnapshot ??= arrayPrefix(this.contextEntries);
		return this.entrySnapshot;
	}
}
