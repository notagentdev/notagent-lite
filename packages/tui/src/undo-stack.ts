export const UNDO_STACK_LIMIT = 100;
const MAX_UNDO_BYTES = 8 * 1024 * 1024;

/** Stores detached snapshots within an entry and retained-byte budget. */
export class UndoStack<S> {
	private stack: { state: S; bytes: number }[] = [];
	private bytes = 0;
	private readonly retainedBytes: (state: S) => number;

	constructor(retainedBytes: (state: S) => number) {
		this.retainedBytes = retainedBytes;
	}

	push(state: S): void {
		const bytes = this.retainedBytes(state);
		if (bytes > MAX_UNDO_BYTES) {
			// An older snapshot would undo across this unrecorded edit.
			this.clear();
			return;
		}
		while (this.stack.length >= UNDO_STACK_LIMIT || this.bytes + bytes > MAX_UNDO_BYTES) {
			const oldest = this.stack.shift();
			if (oldest) this.bytes -= oldest.bytes;
		}
		this.stack.push({ state: structuredClone(state), bytes });
		this.bytes += bytes;
	}

	pop(): S | undefined {
		const entry = this.stack.pop();
		if (!entry) return undefined;
		this.bytes -= entry.bytes;
		return entry.state;
	}

	clear(): void {
		this.stack.length = 0;
		this.bytes = 0;
	}

	get length(): number {
		return this.stack.length;
	}
}
