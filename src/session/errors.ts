import type { PendingToolCall } from "./types.ts";

export class SessionProjectionError extends Error {
	readonly entryId: string;

	constructor(entryId: string, reason: string) {
		super(`Session entry ${entryId}: ${reason}`);
		this.name = "SessionProjectionError";
		this.entryId = entryId;
	}
}

export class PendingToolCallsError extends SessionProjectionError {
	readonly calls: readonly PendingToolCall[];

	constructor(entryId: string, calls: readonly PendingToolCall[]) {
		super(entryId, "pending tool exchange must be resolved first");
		this.name = "PendingToolCallsError";
		this.calls = calls;
	}
}
