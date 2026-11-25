import { ToolPairing } from "./pairing.ts";
import { applySessionSettings, sessionEntryToContextMessages } from "./projection.ts";
import { SystemState } from "./system-state.ts";
import { deepFreeze } from "./tree.ts";
import type { SessionEntry, SessionProjection, SessionProjectionView } from "./types.ts";

export class ProjectionCache {
	private readonly projection: SessionProjection;
	private readonly contextEntries: SessionEntry[];
	readonly system = new SystemState();
	private readonly pairing?: ToolPairing;

	constructor(projection: SessionProjection, trackOverlayTools = false) {
		this.projection = projection;
		this.pairing = trackOverlayTools ? new ToolPairing() : undefined;
		this.contextEntries = projection.entries.map(({ sourceEntry, messages }) => {
			deepFreeze(messages);
			for (const message of messages) {
				if (message.role === "system") this.system.apply(message);
				this.pairing?.accept(message, sourceEntry.id);
			}
			return sourceEntry;
		});
		projection.model = deepFreeze(projection.model);
	}

	append(entry: SessionEntry): void {
		const messages = deepFreeze(sessionEntryToContextMessages(entry));
		for (const message of messages) {
			if (message.role === "system") this.system.apply(message);
			this.pairing?.accept(message, entry.id, true);
		}
		this.contextEntries.push(entry);
		this.projection.entries.push({ sourceEntry: entry, messages });
		this.projection.messages.push(...messages);
		applySessionSettings(this.projection, entry);
		this.projection.model = deepFreeze(this.projection.model);
	}

	getView(): SessionProjectionView {
		return this.projection;
	}

	getProjection(): SessionProjection {
		return {
			...this.projection,
			entries: this.projection.entries.map(({ sourceEntry, messages }) => ({
				sourceEntry,
				messages: messages.slice(),
			})),
			messages: this.projection.messages.slice(),
		};
	}

	getContextEntries(): SessionEntry[] {
		return this.contextEntries.slice();
	}
}
