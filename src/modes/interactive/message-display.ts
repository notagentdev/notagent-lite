import { randomUUID } from "node:crypto";
import type { AssistantItem } from "../../ui/index.ts";

type DisplayText = (messageId: string, index: number, final: boolean, delta: string) => Promise<string>;

/**
 * Shows one assistant message through the MessageDisplay hooks. Completed lines go to the hooks in batches, one batch
 * at a time, and the transcript shows only what came back.
 */
export class MessageDisplay {
	readonly #displayText: DisplayText;
	readonly #show: (item: AssistantItem) => void;
	readonly #id = randomUUID();
	/** For each text block, how much of it the hooks have seen and what they made of it. */
	readonly #blocks = new Map<number, { sent: number; shown: string }>();
	#item?: AssistantItem;
	#index = 0;
	#busy = false;
	#ended = false;

	constructor(displayText: DisplayText, show: (item: AssistantItem) => void) {
		this.#displayText = displayText;
		this.#show = show;
	}

	/** Takes the current state of the message and returns what to show of it now. */
	update(item: AssistantItem): AssistantItem {
		this.#item = item;
		this.#pump();
		return this.#project(item);
	}

	#project(item: AssistantItem): AssistantItem {
		return {
			...item,
			content: item.content.map((part, index) =>
				part.type === "text" ? { ...part, text: this.#blocks.get(index)?.shown ?? "" } : part,
			),
		};
	}

	/** The next batch: every newly completed line of one text block. */
	#next(item: AssistantItem) {
		const texts = item.content.flatMap((part, index) => (part.type === "text" ? [{ index, text: part.text }] : []));
		const total = texts.length;
		for (const [position, { index, text }] of texts.entries()) {
			const block = this.#blocks.get(index) ?? { sent: 0, shown: "" };
			this.#blocks.set(index, block);
			const last = position === total - 1;
			// Only the text of the last block can still grow.
			const complete = !last || !item.streaming;
			const end = complete ? text.length : text.lastIndexOf("\n") + 1;
			if (end > block.sent) return { block, delta: text.slice(block.sent, end), final: last && !item.streaming };
		}
		return undefined;
	}

	#pump(): void {
		const item = this.#item;
		if (this.#busy || this.#ended || !item) return;
		const next = this.#next(item);
		// The last line can already be out when the message ends. The hooks still get a final batch.
		const ending = !next && !item.streaming && this.#index > 0;
		if (!next && !ending) return;
		const { block, delta, final } = next ?? { block: undefined, delta: "", final: true };
		this.#busy = true;
		this.#ended = final;
		if (block) block.sent += delta.length;
		void this.#displayText(this.#id, this.#index++, final, delta)
			.catch(() => delta)
			.then((shown) => {
				this.#busy = false;
				if (block) block.shown += shown;
				if (this.#item) this.#show(this.#project(this.#item));
				this.#pump();
			});
	}
}
