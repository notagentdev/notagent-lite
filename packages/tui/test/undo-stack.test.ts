import assert from "node:assert";
import { describe, it } from "node:test";
import { UNDO_STACK_LIMIT, UndoStack } from "../src/undo-stack.ts";

describe("UndoStack", () => {
	it("returns detached snapshots, most recent first", () => {
		const stack = new UndoStack<{ lines: string[] }>((snapshot) => snapshot.lines.join("").length * 2);
		const state = { lines: ["a"] };
		stack.push(state);
		state.lines.push("b");
		stack.push(state);

		assert.deepStrictEqual(stack.pop(), { lines: ["a", "b"] });
		assert.deepStrictEqual(stack.pop(), { lines: ["a"] });
		assert.strictEqual(stack.pop(), undefined);
	});

	it("keeps at most the limit, dropping the oldest snapshots", () => {
		const stack = new UndoStack<number>(() => 8);
		for (let step = 0; step < UNDO_STACK_LIMIT + 5; step++) stack.push(step);

		assert.strictEqual(stack.length, UNDO_STACK_LIMIT);
		assert.strictEqual(stack.pop(), UNDO_STACK_LIMIT + 4);
		let oldest: number | undefined;
		for (let snapshot = stack.pop(); snapshot !== undefined; snapshot = stack.pop()) oldest = snapshot;
		assert.strictEqual(oldest, 5);
	});
});
