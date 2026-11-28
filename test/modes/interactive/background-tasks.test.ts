import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { fixture } from "../../core/fixture.ts";
import { start } from "./harness.ts";

it("detaches foreground work with Ctrl+B, displays the count, and compacts task rows", async () => {
	const command = `
		const fs = require("node:fs");
		console.log("Foreground process ready");
		const timer = setInterval(() => {
			if (!fs.existsSync("release")) return;
			clearInterval(timer);
			console.log(["Long build", "output"].join(" "));
		}, 10);
	`;
	const { runtime, cwd } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("bash", { command, description: "Build assets" })),
			fauxAssistantMessage(fauxToolCall("task_list", {})),
			fauxAssistantMessage("I can keep working."),
			fauxAssistantMessage("The assets are ready."),
		],
		{ mode: "tui", folding: false },
	);
	let log: string | undefined;
	runtime.subscribe((event) => {
		if (event.type === "tool_execution_end" && event.toolName === "bash") log = event.result?.details?.fullOutputPath;
	});
	const app = await start(runtime);
	try {
		app.terminal.key("ab");
		app.terminal.key("\x02");
		app.terminal.key("X");
		const ui = runtime.extensionRunner.createCommandContext().ui;
		expect(ui.getEditorText()).toBe("aXb");
		ui.setEditorText("");
		app.terminal.enter("Build the assets");
		await app.see("Foreground process ready");
		app.terminal.key("\x02");
		await app.see("Task (list running)");
		await app.see("1 task");
		await app.see(/1 bash$/m);
		await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
		await writeFile(join(cwd, "release"), "");
		await app.see("Build assets completed.");
		await app.see("The assets are ready.");
		expect(app.screen()).not.toContain("1 bash");
		expect(app.screen()).not.toContain("<task-finished");
		expect(app.screen()).not.toContain("Long build output");
	} finally {
		app.terminal.key("\x03");
		app.terminal.key("\x03");
		await app.closed;
		if (log) await rm(log, { force: true });
	}
});
