import type { SystemMessage, Tool } from "@earendil-works/pi-ai";

/** Replay only declarations needed for the next diff. The transcript retains text and ordering. */
export class SystemState {
	readonly sections: Record<string, string> = Object.create(null);
	readonly tools = new Map<string, Tool>();
	timestamp?: number;

	apply(message: SystemMessage): void {
		this.timestamp ??= message.timestamp;
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete this.sections[name];
			else this.sections[name] = value;
		}
		for (const { name } of message.toolsRemoved ?? []) {
			this.tools.delete(name);
		}
		for (const tool of message.toolsAdded ?? []) {
			this.tools.set(tool.name, tool);
		}
	}
}
