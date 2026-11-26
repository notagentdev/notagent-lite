import { contentText, type SystemMessage, type Tool } from "@earendil-works/pi-ai";

/** Replay only declarations needed for the current system head, in transcript order. */
export class SystemState {
	readonly sections: Record<string, string> = Object.create(null);
	private readonly declarations = new Map<string, Tool>();
	private toolSnapshot?: ReadonlyMap<string, Tool>;
	timestamp?: number;
	private content = "";

	get tools(): ReadonlyMap<string, Tool> {
		// Replay can apply many patches before a reader needs the current declaration identity.
		this.toolSnapshot ??= new Map(this.declarations);
		return this.toolSnapshot;
	}

	head(): SystemMessage {
		return {
			role: "system",
			content: this.content,
			sections: { ...this.sections },
			...(this.declarations.size ? { toolsAdded: [...this.declarations.values()] } : {}),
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
			this.declarations.delete(name);
		}
		for (const tool of message.toolsAdded ?? []) {
			this.declarations.set(tool.name, tool);
		}
		if (message.toolsRemoved?.length || message.toolsAdded?.length) this.toolSnapshot = undefined;
	}
}
