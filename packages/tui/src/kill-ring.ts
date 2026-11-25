interface KillSpan<T> {
	start: number;
	end: number;
	value: T;
}

interface KillEntry<T> {
	text: string;
	spans: readonly KillSpan<T>[];
}

/** Ring buffer for Emacs-style kills, including metadata attached to a range of killed text. */
export class KillRing<T = never> {
	private ring: KillEntry<T>[] = [];

	push(
		text: string,
		opts: { prepend: boolean; accumulate?: boolean },
		spans: readonly KillSpan<T>[] = [],
	): void {
		if (!text) return;
		const previous = opts.accumulate ? this.ring.at(-1) : undefined;
		if (previous) {
			const first = opts.prepend ? { text, spans } : previous;
			const second = opts.prepend ? previous : { text, spans };
			const offset = first.text.length;
			this.ring[this.ring.length - 1] = {
				text: first.text + second.text,
				spans: first.spans.concat(second.spans.map((span) => ({
					...span,
					start: span.start + offset,
					end: span.end + offset,
				}))),
			};
		} else {
			this.ring.push({ text, spans });
		}
	}

	peek(): string | undefined {
		return this.peekEntry()?.text;
	}

	peekEntry(): KillEntry<T> | undefined {
		return this.ring.at(-1);
	}

	/** Move last entry to front (for yank-pop cycling). */
	rotate(): void {
		if (this.ring.length <= 1) return;
		const last = this.ring.pop();
		if (last) this.ring.unshift(last);
	}

	get length(): number {
		return this.ring.length;
	}
}
