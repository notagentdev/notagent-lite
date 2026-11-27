import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { startupBuiltins } from "../../../src/cli/builtins.ts";
import { deferred, fixture } from "../../core/fixture.ts";
import { start } from "./harness.ts";

it("renders the goal footer, replacement dialog, and compact goal messages and tool rows in chat", async () => {
	const gate = deferred();
	const { runtime } = await fixture(
		[
			async () => {
				await gate.promise;
				return fauxAssistantMessage(fauxToolCall("update_goal", { status: "complete" }));
			},
			fauxAssistantMessage("The requested work is done."),
		],
		{
			mode: "tui",
			folding: false,
			loadInlineExtensions: (cwd, models) =>
				startupBuiltins(
					{
						mode: "interactive",
						args: parseArgs(["--no-mcp"]),
						argv: [],
						cwd,
						agentDir: cwd,
						env: {},
						report: (error) => {
							throw new Error(error);
						},
					},
					models,
				),
		},
	);
	const app = await start(runtime);
	try {
		app.terminal.enter("/goal Render the goal surface");
		// The indicator ends the footer's second row, under the model. It is no status row of its own.
		await app.see(/ Pursuing goal \(\d+[smh]\)$/m);
		expect(app.screen()).not.toMatch(/^ {2}Pursuing goal/m);
		const footer = app.screen().split("\n").slice(-2);
		expect(footer[1]).toMatch(/Pursuing goal \(\d+[smh]\)$/);
		// The row above it is the stats row with the context fill.
		expect(footer[0]).toMatch(/%\/|\?\//);
		await app.see("Goal continued");
		app.terminal.enter("/goal Pause and edit a goal");
		await app.see("Replace goal?");
		await app.see("Set the new objective and start it now");
		await app.see("Keep the current goal");
		app.terminal.key("\x1b[B");
		app.terminal.key("\r");
		app.terminal.enter("/goal edit");
		await app.see("Type a goal objective and press Enter");
		await app.see("Edit goal");
		app.terminal.enter(" quickly");
		await app.see("Render the goal surface quickly");
		expect(runtime.getQueueSnapshot()).toEqual({ steering: [], followUp: [] });
		expect(app.screen()).not.toContain("Steering:");
		gate.resolve();
		await app.see("Goal achieved");
		await app.see("Goal (update: complete)");
		await app.see("Goal complete");
		await app.see("Goal objective updated");
		await app.see("The requested work is done.");
		expect(app.screen()).not.toContain("Continuation behavior:");
	} finally {
		gate.resolve();
		app.terminal.key("\x03");
		app.terminal.key("\x03");
		await app.closed;
	}
});

it("keeps a goal edit out of the interactive queue and out of the prompt on Escape", async () => {
	const release = deferred();
	const requested = deferred();
	const { runtime } = await fixture(
		[
			async () => {
				requested.resolve();
				await release.promise;
				return fauxAssistantMessage("Response after Escape");
			},
		],
		{
			mode: "tui",
			folding: false,
			loadInlineExtensions: (cwd, models) =>
				startupBuiltins(
					{
						mode: "interactive",
						args: parseArgs(["--no-mcp"]),
						argv: [],
						cwd,
						agentDir: cwd,
						env: {},
						report: (error) => {
							throw new Error(error);
						},
					},
					models,
				),
		},
	);
	const app = await start(runtime);
	try {
		app.terminal.enter("/goal Interactive editing");
		await requested.promise;
		app.terminal.enter("/goal edit");
		await app.see("Type a goal objective and press Enter");
		app.terminal.enter(" revised");
		await app.see("Interactive editing revised");
		expect(runtime.getQueueSnapshot()).toEqual({ steering: [], followUp: [] });
		app.terminal.key("\x1b");
		release.resolve();
		await app.see("Goal paused (/goal resume)");
		expect(runtime.extensionRunner.createCommandContext().ui.getEditorText()).toBe("");
	} finally {
		release.resolve();
		app.terminal.key("\x03");
		app.terminal.key("\x03");
		await app.closed;
	}
});

it("uses one Goal title for tool actions and truncates the create preview by graphemes", async () => {
	const grapheme = "e\u0301";
	const objective = `${grapheme.repeat(60)}HIDDEN`;
	const { runtime } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("get_goal", {})),
			fauxAssistantMessage(fauxToolCall("create_goal", { objective })),
			fauxAssistantMessage(fauxToolCall("update_goal", { status: "invalid" })),
			fauxAssistantMessage(fauxToolCall("update_goal", { status: "complete" })),
			fauxAssistantMessage("Finished checking the tool rows."),
		],
		{
			mode: "tui",
			folding: false,
			loadInlineExtensions: (cwd, models) =>
				startupBuiltins(
					{
						mode: "interactive",
						args: parseArgs(["--no-mcp"]),
						argv: [],
						cwd,
						agentDir: cwd,
						env: {},
						report: (error) => {
							throw new Error(error);
						},
					},
					models,
				),
		},
	);
	const app = await start(runtime);
	try {
		app.terminal.enter("Check the tool rows");
		await app.see("Finished checking the tool rows.");
		await app.see("Goal (get)");
		await app.see("No goal is currently set.");
		await app.see(`Goal (create: ${grapheme.repeat(60)})`);
		expect(app.screen()).not.toContain("HIDDEN");
		await app.see("Goal (update: invalid)");
		await app.see("update_goal can only mark the existing goal complete");
	} finally {
		app.terminal.key("\x03");
		app.terminal.key("\x03");
		await app.closed;
	}
});
