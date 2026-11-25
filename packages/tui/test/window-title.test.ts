import assert from "node:assert/strict";
import { it } from "node:test";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

for (const mode of ["regular", "fullscreen"]) {
	it(`queues a title requested by rendering after the ${mode} frame and restores it on stop`, async (context) => {
		const terminal = new VirtualTerminal();
		const tui = mode === "regular" ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal);
		const writes = context.mock.method(terminal, "write");
		const titles = context.mock.method(terminal, "setTitle", (title: string) => terminal.write(`\x1b]0;${title}\x07`));
		tui.addChild({
			render() {
				tui.setWindowTitle(" Working\n\u202e\x1b[31m title ");
				return ["frame content"];
			},
			invalidate() {},
		});
		tui.start();
		try {
			tui.renderNow();
			assert.equal(titles.mock.callCount(), 0);
			await Promise.resolve();
			assert.deepEqual(
				titles.mock.calls.map(({ arguments: args }) => args),
				[["Working title"]],
			);
			const output = writes.mock.calls.map(({ arguments: args }) => args[0]).join("");
			assert.match(output, /\x1b\[\?2026h.*frame content.*\x1b\[\?2026l.*\x1b\[22;0t\x1b\]0;Working title\x07/s);
			tui.setWindowTitle("Pending title");
		} finally {
			tui.stop({ preserveScreen: true });
		}
		await Promise.resolve();
		assert.equal(titles.mock.callCount(), 1);
		assert.equal(writes.mock.calls.at(-1)?.arguments[0], "\x1b[23;0t");
	});
}
