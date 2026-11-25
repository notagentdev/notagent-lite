import { contentText, type SystemMessage, type Tool } from "@earendil-works/pi-ai";

/** Replay only declarations needed for the current system head, in transcript order. */
export class SystemState {
	readonly sections: Record<string, string> = Object.create(null);
	readonly tools = new Map<string, Tool>();
	timestamp?: number;
	private content = "";

	head(): SystemMessage {
		return {
			role: "system",
			content: this.content,
			sections: { ...this.sections },
			...(this.tools.size ? { toolsAdded: [...this.tools.values()] } : {}),
			timestamp: this.timestamp ?? 0,
		};
	}

	apply(message: SystemMessage): void {
		this.timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text) this.content += this.content ? `\n\n${text}` : text;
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
