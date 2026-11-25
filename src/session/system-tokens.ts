import { contentText, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import { estimateTokens } from "./tokens.ts";

/** Incremental sizes of both possible adapter projections of a system transcript. */
export class SystemTokenCounter {
	private readonly sections = new Map<string, number>();
	private readonly tools = new Map<string, number>();
	private readonly toolLengths = new WeakMap<Tool, number>();
	private sectionLength = 0;
	private toolLength = 0;
	private contentLength = 0;
	private inPlace = 0;

	get collapsed(): number {
		const tools = this.tools.size ? this.toolLength + this.tools.size + 1 : 0;
		return Math.ceil((this.contentLength + this.sectionLength + tools) / 4);
	}

	get patches(): number {
		return this.inPlace;
	}

	append(message: SystemMessage): void {
		this.inPlace += estimateTokens(message);
		const length = contentText(message.content).length;
		if (length) this.contentLength += length + (this.contentLength ? 2 : 0);
		for (const [name, text] of Object.entries(message.sections ?? {})) {
			const size = text?.length ?? 0;
			this.sectionLength += size - (this.sections.get(name) ?? 0);
			if (text === null) this.sections.delete(name);
			else this.sections.set(name, size);
		}
		for (const { name } of message.toolsRemoved ?? []) {
			this.toolLength -= this.tools.get(name) ?? 0;
			this.tools.delete(name);
		}
		for (const tool of message.toolsAdded ?? []) {
			let size = this.toolLengths.get(tool);
			if (size === undefined) {
				size = JSON.stringify(tool).length;
				this.toolLengths.set(tool, size);
			}
			this.toolLength += size - (this.tools.get(tool.name) ?? 0);
			this.tools.set(tool.name, size);
		}
	}
}
