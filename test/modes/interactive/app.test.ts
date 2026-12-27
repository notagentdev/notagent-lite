import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Text, TuiAltScreen, TuiMainScreen } from "@notagent-lite/tui";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { defineTool } from "../../../src/extensions/index.ts";
import * as gitBranch from "../../../src/modes/interactive/git-branch.ts";
import { deferred, fixture } from "../../core/fixture.ts";
import { RecordingTerminal, start } from "./harness.ts";

let cancel: AbortController | undefined;
let appClosed: Promise<number> | undefined;
afterEach(async () => {
	cancel?.abort();
	await appClosed;
	cancel = undefined;
	appClosed = undefined;
});

async function run(...[runtime, options]: Parameters<typeof start>) {
	cancel = new AbortController();
	const app = await start(runtime, { signal: cancel.signal, ...options });
	appClosed = app.closed;
	return app;
}

it("renders startup notices and loaded resources above a resumed conversation", async () => {
	const { runtime, session, model } = await fixture([], {
		extensions: [{ name: "startup-fixture", factory: () => undefined }],
	});
	await session.appendMessage({ role: "user", content: "First resumed message", timestamp: 1 });
	await session.appendMessage({
		...fauxAssistantMessage("Resumed answer"),
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 2,
	});
	const ui = await run(runtime, {
		startupEvents: [
			{ type: "resource_diagnostic", diagnostic: { type: "warning", path: "startup.md", message: "Startup notice" } },
		],
	});
	expect(ui.screen()).toMatch(
		/startup\.md: Startup notice[\s\S]*\[Extensions\][\s\S]*First resumed message[\s\S]*Resumed answer/,
	);
	expect(ui.terminal.output.join("")).toMatch(/\[Extensions\][\s\S]*First resumed message/);
	await ui.quit();
});

it("caps a long loaded session, then clears and replays the tail on expansion and session switches", async () => {
	const clear = "\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[H";
	const { runtime, session, model } = await fixture([], {
		persist: true,
		settings: { terminal: { resizeReflowMaxRows: 28 } },
	});
	for (let index = 0; index < 80; index++) {
		await session.appendMessage({ role: "user", content: `History row ${index}.`, timestamp: index });
	}
	await session.appendMessage({
		...fauxAssistantMessage("Newest answer."),
		content: [
			{ type: "thinking", thinking: "Expanded reasoning content." },
			{ type: "text", text: "Newest answer." },
		],
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 81,
	});
	await session.appendSessionInfo("Original replay");
	const original = runtime.sessionId;
	const ui = await run(runtime);
	await ui.see("Newest answer.");
	expect(ui.screen()).toContain("Earlier messages");
	expect(ui.screen()).not.toMatch(/History row 0\.|Expanded reasoning content/);
	expect(ui.terminal.output.join("")).toContain("History row 79.");
	expect(ui.terminal.output.join("")).not.toMatch(/History row 0\.|\x1b\[3J/);
	expect(ui.app.transcript.stats.itemRenders).toBeLessThan(20);

	let writesFrom = ui.terminal.output.length;
	ui.terminal.columns = 82;
	ui.app.tui.renderNow();
	await vi.waitFor(() => expect(ui.terminal.output.slice(writesFrom).join("")).toContain(clear));
	expect(ui.terminal.output.slice(writesFrom).join("")).toContain("Newest answer.");
	expect(ui.terminal.output.slice(writesFrom).join("")).not.toContain("History row 0.");

	writesFrom = ui.terminal.output.length;
	ui.terminal.key("\x0f");
	await ui.see("Expanded reasoning content.");
	expect(ui.terminal.output.slice(writesFrom).join("")).toContain(clear);
	expect(ui.screen()).not.toContain("History row 0.");

	writesFrom = ui.terminal.output.length;
	ui.terminal.enter("/new");
	await vi.waitFor(() => expect(runtime.sessionId).not.toBe(original));
	await vi.waitFor(() => expect(ui.terminal.output.slice(writesFrom).join("")).toContain(clear));
	await ui.see("❯");
	expect(ui.screen()).not.toContain("Earlier messages");
	expect(ui.screen()).not.toContain("Newest answer.");

	ui.terminal.enter("/resume");
	await ui.see("Original replay");
	writesFrom = ui.terminal.output.length;
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionId).toBe(original));
	await ui.see("Newest answer.");
	expect(ui.terminal.output.slice(writesFrom).join("")).toContain(clear);
	expect(ui.screen()).not.toContain("History row 0.");
	await ui.quit();
});

it("keeps native scrollback when Git reports a branch after the loaded history frame", async () => {
	const branchChanged = Promise.withResolvers<Parameters<typeof gitBranch.watchGitBranch>[2]>();
	const watch = vi.spyOn(gitBranch, "watchGitBranch").mockImplementation(async (_cwd, _signal, changed) => {
		branchChanged.resolve(changed);
		return undefined;
	});
	try {
		const { runtime, session } = await fixture([], { persist: true });
		for (let row = 0; row < 80; row++) {
			await session.appendMessage({ role: "user", content: `Resumed row ${row}.`, timestamp: row });
		}
		const ui = await run(runtime, { workspaceInFooter: true });
		const writes = () => ui.terminal.output.join("");
		await vi.waitFor(() => expect(writes()).toContain("Resumed row 79."));
		expect(writes()).not.toContain("\x1b[3J");
		const changed = await branchChanged.promise;
		for (const branch of ["delayed-git-branch", "next-git-branch"]) {
			changed(branch);
			await vi.waitFor(() => expect(writes()).toContain(branch));
			expect(writes()).not.toContain("\x1b[3J");
		}
		await ui.quit();
	} finally {
		watch.mockRestore();
	}
});

it("keeps native scrollback when a finished tool refreshes its renderer above the viewport", async () => {
	let invalidate: (() => void) | undefined;
	let update = 0;
	let rendered = -1;
	const tool = defineTool({
		name: "refresh_result",
		label: "Refresh result",
		description: "Refreshes a completed tool result",
		parameters: Type.Object({}),
		renderResult: (_result, _options, _theme, context) => {
			invalidate = context.invalidate;
			rendered = update;
			return new Text(`Tool result version ${update}`);
		},
		async execute() {
			return { content: [{ type: "text", text: "finished" }], details: {} };
		},
	});
	const answer = Array.from({ length: 40 }, (_, row) => `Answer paragraph ${row}.`).join("\n\n");
	const { runtime } = await fixture(
		[fauxAssistantMessage(fauxToolCall("refresh_result", {}, { id: "refresh" })), fauxAssistantMessage(answer)],
		{ customTools: [tool] },
	);
	const ui = await run(runtime);
	const writes = () => ui.terminal.output.join("");
	ui.terminal.enter("Call the tool");
	await vi.waitFor(() => expect(writes()).toContain("Answer paragraph 39."));
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	expect(writes()).toContain("Tool result version 0");
	if (!invalidate) throw new Error("Tool result renderer did not run");
	for (update = 1; update <= 4; update++) {
		invalidate();
		await vi.waitFor(() => expect(rendered).toBe(update));
	}
	await ui.quit();
	expect(writes()).not.toMatch(/Tool result version [1-4]|\x1b\[3J/);
});

it("rebuilds native scrollback once when a streamed Markdown table settles", async () => {
	const tableRows = Array.from(
		{ length: 70 },
		(_, row) => `| row ${row} | ${"x".repeat(4 + Math.floor(row / 5))} | note ${row} |`,
	);
	const answer = `A table follows.\n\n| Name | Value | Note |\n| --- | --- | --- |\n${tableRows.join("\n")}\n\nDone.`;
	const { runtime } = await fixture([fauxAssistantMessage(answer)], { tokensPerSecond: 400 });
	const terminal = new RecordingTerminal();
	terminal.rows = 24;
	const writes = () => terminal.output.join("");
	const clears = () => writes().split("\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[H").length - 1;
	const atMessageEnd = Promise.withResolvers<{ clears: number; sawTable: boolean }>();
	const unsubscribe = runtime.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant")
			atMessageEnd.resolve({ clears: clears(), sawTable: writes().includes("note 40") });
	});
	try {
		const ui = await run(runtime, { terminal });
		terminal.enter("table please");
		await vi.waitFor(() => expect(runtime.isIdle).toBe(true), { timeout: 5000 });
		expect(await atMessageEnd.promise).toEqual({ clears: 0, sawTable: true });
		await vi.waitFor(() => expect(clears()).toBe(1));
		await ui.quit();
		expect(clears()).toBe(1);
	} finally {
		unsubscribe();
	}
});

it("starts in regular mode, sends editor input, reflects model changes and shows the latest cache hit rate", async () => {
	const { runtime } = await fixture(
		[fauxAssistantMessage("First streamed answer."), fauxAssistantMessage("Second streamed answer.")],
		{
			models: [
				{ id: "first-model", reasoning: true },
				{ id: "second-model", reasoning: true },
			],
		},
	);
	const clipboard = vi.fn<(text: string) => Promise<void>>(async () => undefined);
	const ui = await run(runtime, { copyText: clipboard });
	expect(ui.app.tui.mode).toBe("regular");
	expect(ui.screen()).toMatch(/Welcome to notagent-lite[\s\S]+❯[\s\S]+first-model/);
	ui.terminal.key("h");
	ui.terminal.key("i");
	ui.terminal.key("\r");
	await ui.see("First streamed answer.");
	ui.terminal.key("\x1b[A");
	await ui.see("❯ hi");
	ui.terminal.key("\x03");
	ui.terminal.enter("test second");
	await ui.see("Second streamed answer.");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	const request = runtime
		.getSessionStats()
		.requests.filter(({ kind }) => kind === "assistant")
		.at(-1);
	if (!request) throw new Error("Expected the latest provider usage");
	const { cacheRead, cacheWrite, input } = request.usage;
	expect(cacheRead).toBeGreaterThan(0);
	await ui.see(`CHR${((cacheRead / (input + cacheRead + cacheWrite)) * 100).toFixed(1)}%`);
	ui.terminal.enter("/model second-model");
	await ui.see(/second-model.*•/);
	ui.terminal.enter("/copy");
	await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith("Second streamed answer."));
	await ui.quit();
});

it("renders tools, changes their expansion, and runs shell commands in fullscreen", async () => {
	const tool = defineTool({
		name: "example",
		label: "Example",
		description: "Example tool",
		parameters: Type.Object({ marker: Type.String() }),
		async execute() {
			return { content: [{ type: "text", text: "tool response" }], details: {} };
		},
	});
	const { runtime } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("example", { marker: "expand-me" }, { id: "call-1" })),
			fauxAssistantMessage("Tool is done."),
		],
		{ customTools: [tool], settings: { tuiMode: "fullscreen" } },
	);
	const ui = await run(runtime);
	expect(ui.app.tui.mode).toBe("fullscreen");
	ui.terminal.enter("tools please");
	await ui.see("Tool is done.");
	await ui.see("tool response");
	expect(ui.screen()).not.toContain("expand-me");
	ui.terminal.key("\x0f");
	await ui.see("expand-me");
	ui.terminal.key("\x0f");
	await ui.see("Tool output: collapsed");
	expect(ui.screen()).not.toContain("expand-me");
	ui.terminal.enter('!console.log("shell-output-value")');
	await ui.see("shell-output-value");
	await vi.waitFor(() => expect(runtime.messages.some((message) => message.role === "bashExecution")).toBe(true));
	await ui.quit();
});

it("puts a shell line back into the editor when another command is still running", async () => {
	const { runtime, cwd } = await fixture();
	const ui = await run(runtime);
	const editor = () => runtime.extensionRunner.getUIContext().getEditorText();
	const release = JSON.stringify(join(cwd, "release"));
	ui.terminal.enter(
		`!const t=setInterval(()=>{if(require("node:fs").existsSync(${release})){clearInterval(t);console.log("ended")}},20)`,
	);
	await vi.waitFor(() => expect(runtime.isBashRunning).toBe(true));
	ui.terminal.enter("!second --flag");
	await ui.see("A shell command is already running");
	expect(editor()).toBe("!second --flag");
	runtime.extensionRunner.getUIContext().setEditorText("");
	await writeFile(join(cwd, "release"), "");
	await vi.waitFor(() => expect(runtime.isBashRunning).toBe(false), { timeout: 5_000 });
	await ui.quit();
});

it("asks the terminal for its background and fades the working shimmer toward it", async () => {
	const answer = deferred();
	const { runtime } = await fixture(
		[
			async () => {
				await answer.promise;
				return fauxAssistantMessage("Done");
			},
		],
		{ settings: { terminal: { trueColor: true } } },
	);
	const ui = await run(runtime);
	expect(ui.terminal.output.join("")).toContain("\x1b]11;?\x07");
	// A pure red background, then the DA1 reply that ends the query.
	ui.terminal.key("\x1b]11;rgb:ffff/0000/0000\x07");
	ui.terminal.key("\x1b[?62c");
	ui.terminal.enter("work");
	await ui.see("Working...");
	// The band pulls the grey text toward red; the fallback (black) would lower red with the other channels.
	await vi.waitFor(() => {
		ui.app.tui.renderNow();
		const raw =
			ui.app.tui instanceof TuiAltScreen ? ui.app.tui.getScreenLines() : ui.app.tui.render(ui.terminal.columns);
		const row = raw.find((line) => line.includes("Work") || line.includes("orking")) ?? "";
		const reddish = [...row.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].some(
			([, r, g, b]) => Number(r) - Number(g) > 60 && Number(r) - Number(b) > 60,
		);
		expect(reddish).toBe(true);
	});
	answer.resolve();
	await ui.see("Done");
	await ui.quit();
});

it("steers and follows up while a request is active, and restores queued input when interrupted", async () => {
	const first = deferred();
	const blocking = deferred();
	const { runtime, payloads } = await fixture(
		[
			async () => {
				await first.promise;
				return fauxAssistantMessage("Initial answer");
			},
			fauxAssistantMessage("Steered answer"),
			fauxAssistantMessage("Follow-up answer"),
			async (ctx, options) => {
				expect(ctx.messages.length).toBeGreaterThan(0);
				blocking.resolve();
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("Aborted answer");
			},
		],
		{ payload: true },
	);
	const ui = await run(runtime);
	ui.terminal.enter("first");
	await ui.see("Working...");
	ui.terminal.enter("steer now");
	ui.terminal.key("\x1b[200~follow later\x1b[201~");
	ui.terminal.queueFollowUp();
	await ui.see("Steering: steer now");
	await ui.see("Follow-up: follow later");
	first.resolve();
	await ui.see("Follow-up answer");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	expect(payloads[1]).toEqual(
		expect.arrayContaining([expect.objectContaining({ role: "user", content: [{ type: "text", text: "steer now" }] })]),
	);
	expect(payloads[2]).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ role: "user", content: [{ type: "text", text: "follow later" }] }),
		]),
	);
	ui.terminal.enter("block");
	await vi.waitFor(() => expect(runtime.isStreaming).toBe(true));
	await expect(
		Promise.race([
			blocking.promise.then(() => "ready"),
			vi.waitFor(
				() => {
					if (runtime.isIdle) return "idle";
					throw new Error("Still running");
				},
				{ timeout: 3000 },
			),
		]),
	).resolves.toBe("ready");
	ui.terminal.enter("restore this");
	await ui.see("Steering: restore this");
	ui.terminal.key("\x1b");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	await ui.see("❯ restore this");
	await ui.quit();
});

it("opens extension dialogs and mounts widgets, status, custom components and a custom tool renderer", async () => {
	const dispose = vi.fn();
	const tool = defineTool({
		name: "sample",
		label: "Sample",
		description: "Custom render test",
		parameters: Type.Object({}),
		renderCall: () => new Text("Custom call render"),
		renderResult: () => new Text("Custom result render"),
		async execute() {
			return { content: [{ type: "text", text: "ordinary output" }], details: {} };
		},
	});
	const { runtime } = await fixture(
		[fauxAssistantMessage(fauxToolCall("sample", {})), fauxAssistantMessage("complete")],
		{
			extensions: [
				(pi) => {
					pi.registerTool(tool);
					pi.registerCommand("decorate", {
						description: "Show extension UI",
						async handler(args, ctx) {
							expect(args).toBe("");
							const choice = await ctx.ui.select("Choose a color", ["red", "blue"]);
							ctx.ui.notify(`Selected ${choice}`, "info");
							ctx.ui.setStatus("state", "Extension status visible");
							ctx.ui.setWidget("notes", ["Extension widget visible"], { placement: "belowEditor" });
							await ctx.ui.custom<void>((tui, theme, keys, done) => {
								expect(tui.mode).toBe("regular");
								expect(theme.name).toBeDefined();
								expect(keys.getKeys("app.interrupt")).toContain("escape");
								const text = new Text("Custom component active");
								return {
									render: (width) => text.render(width),
									invalidate: () => text.invalidate(),
									handleInput: () => done(),
									dispose,
								};
							});
						},
					});
				},
			],
		},
	);
	const ui = await run(runtime);
	ui.terminal.enter("/decorate");
	await ui.see("Choose a color");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await ui.see("Selected blue");
	await ui.see("Custom component active");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
	await ui.see("Extension status visible");
	await ui.see("Extension widget visible");
	ui.terminal.enter("call tool");
	await ui.see("Custom call render");
	await ui.see("Custom result render");
	await ui.quit();
});

it("adds a hook refusal as a notice and leaves the prompt out of the branch", async () => {
	const hooks = [
		{
			event: "UserPromptSubmit" as const,
			source: "test hook",
			timeout_ms: 2000,
			command: 'console.log(JSON.stringify({hook_output:{decision:"deny",reason:"Fixture hook denied the prompt"}}));',
		},
	];
	const { runtime, faux } = await fixture([fauxAssistantMessage("unused")], { hooks });
	const ui = await run(runtime, { hooks: () => hooks });
	ui.terminal.enter("denied request");
	await ui.see("Fixture hook denied the prompt");
	expect(runtime.messages.some(({ role }) => role === "user")).toBe(false);
	expect(faux.state.callCount).toBe(0);
	ui.terminal.key("\x03");
	ui.terminal.enter("/hooks");
	await ui.see("UserPromptSubmit · test hook");
	await ui.quit();
});

it("drains input and restores the cursor after renderer startup throws", async () => {
	const { runtime } = await fixture();
	class BrokenTerminal extends RecordingTerminal {
		override start(): void {
			super.start();
			throw new Error("terminal start failed");
		}
	}
	const term = new BrokenTerminal();
	const { runInteractiveMode } = await import("../../../src/modes/interactive/index.ts");
	expect(await runInteractiveMode(runtime, { terminal: term, readKeybindings: () => undefined })).toBe(1);
	expect(term.output).toContain("drain");
	expect(term.output).toContain("stop");
	expect(term.output.at(-1)).toBe("show");
});

it("renders only the active tail while a long session streams", async () => {
	const { runtime, session } = await fixture([fauxAssistantMessage("The streamed answer is `here`.")], {
		tokensPerSecond: 80,
		models: [{ id: "large-window", contextWindow: 2_000_000 }],
	});
	for (let i = 0; i < 15001; i++) {
		await session.appendMessage({ role: "user", content: `historical message ${i}`, timestamp: i });
	}
	const ui = await run(runtime);
	await ui.see("historical message 15000");
	const before = { ...ui.app.transcript.stats };
	const presentationBefore = ui.app.presentationStats.assistantSnapshots;
	const renderer = ui.app.tui;
	expect(renderer).toBeInstanceOf(TuiMainScreen);
	if (!(renderer instanceof TuiMainScreen)) throw new Error("Expected regular renderer");
	let updates = 0;
	let largestDiff = 0;
	runtime.subscribe((event) => {
		if (event.type === "message_update") {
			updates++;
			largestDiff = Math.max(largestDiff, renderer.debugStats.rowsDiffed);
		}
	});
	ui.terminal.enter("new message");
	await ui.see("The streamed answer is here.");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	expect(updates).toBeGreaterThan(1);
	expect(ui.app.transcript.stats.itemRenders - before.itemRenders).toBeLessThan(60);
	expect(ui.app.transcript.stats.rowsWritten - before.rowsWritten).toBeLessThan(150);
	expect(largestDiff).toBeLessThan(100);
	expect(ui.app.presentationStats.assistantSnapshots - presentationBefore).toBeLessThanOrEqual(updates + 2);
	await ui.quit();
});

it("dismissing an overlay restores the editor and reload disposes the previous generation's widgets", async () => {
	const disposed = vi.fn();
	const stale: Array<() => void> = [];
	const { runtime } = await fixture([], {
		extensions: [
			(pi) => {
				pi.registerCommand("overlay", {
					async handler(args, ctx) {
						expect(args).toBe("");
						stale.push(() => ctx.ui.setStatus("stale", "stale output"));
						ctx.ui.setWidget("generation", () => Object.assign(new Text("Generation widget"), { dispose: disposed }));
						const value = await ctx.ui.custom<string>(
							(tui, theme, keys, done) => {
								expect(tui.mode).toBe("fullscreen");
								expect(theme.name).toBeDefined();
								const text = new Text("Overlay fixture");
								return {
									render: (width) => text.render(width),
									invalidate: () => text.invalidate(),
									handleInput: (data) => {
										if (keys.matches(data, "tui.select.cancel")) done("dismissed");
									},
								};
							},
							{
								overlay: true,
								overlayOptions: () => ({ anchor: "top-center", width: 36 }),
								blocked: { kind: "question", message: "Overlay fixture" },
							},
						);
						ctx.ui.notify(`Overlay ${value}`);
					},
				});
				pi.registerCommand("timed", {
					async handler(args, ctx) {
						expect(args).toBe("");
						const value = await ctx.ui.select("Time-limited fixture", ["One"], { timeout: 60 });
						ctx.ui.notify(value ?? "Timed dialog expired");
					},
				});
			},
		],
	});
	const ui = await run(runtime, { tuiMode: "fullscreen" });
	ui.terminal.enter("/overlay");
	await ui.see("Overlay fixture");
	expect(ui.terminal.statuses.at(-1)).toMatchObject({ state: "blocked", kind: "question", message: "Overlay fixture" });
	ui.terminal.key("\x1b");
	await ui.see("Overlay dismissed");
	await ui.see("Generation widget");
	ui.terminal.enter("/timed");
	await ui.see("Timed dialog expired");
	expect(ui.terminal.statuses.at(-1)?.state).toBe("idle");
	ui.terminal.enter("/reload");
	await ui.see("Configuration and resources reloaded.");
	expect(disposed).toHaveBeenCalledOnce();
	const captured = stale[0];
	if (!captured) throw new Error("Expected a captured extension UI method");
	expect(captured).toThrow();
	expect(ui.screen()).not.toContain("Generation widget");
	await ui.quit();
});

it("passes clipboard images as prompt attachments and restores the terminal on host cancellation", async () => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("Image received")], {
		models: [{ id: "vision", input: ["text", "image"] }],
		payload: true,
	});
	const image = {
		type: "image" as const,
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE9sAAAAASUVORK5CYII=",
	};
	const ui = await run(runtime, { pasteImage: async () => image });
	ui.terminal.key("\x16");
	await ui.see("Image attached");
	ui.terminal.enter("Describe this image");
	await ui.see("Image received");
	expect(payloads[0]).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				role: "user",
				content: expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]),
			}),
		]),
	);
	cancel?.abort();
	expect(await ui.closed).toBe(130);
	expect(ui.terminal.output).toContain("drain");
	expect(ui.terminal.output.at(-1)).toBe("show");
});

it("hands terminal control to the external editor and resumes with its edited draft", async () => {
	const command = JSON.stringify(process.execPath);
	const { runtime, cwd } = await fixture([], { settings: { externalEditor: `${command} editor-fixture.cjs` } });
	await writeFile(join(cwd, "editor-fixture.cjs"), 'require("node:fs").appendFileSync(process.argv[2], " edited");');
	const ui = await run(runtime);
	ui.terminal.key("draft");
	ui.terminal.key("\x07");
	await ui.see("draft edited");
	expect(ui.terminal.output.filter((chunk) => chunk === "start")).toHaveLength(2);
	expect(ui.terminal.output).toContain("drain");
	await ui.quit();
});

it("stops the renderer and reports a cleanup failure when input draining rejects", async () => {
	const { runtime } = await fixture();
	class DrainFailure extends RecordingTerminal {
		override async drainInput(): Promise<void> {
			await super.drainInput();
			throw new Error("the drain failed");
		}
	}
	const terminal = new DrainFailure();
	const reportError = vi.fn();
	const write = vi.fn();
	const ui = await run(runtime, { terminal, reportError, stderr: { write } });
	terminal.enter("/quit");
	expect(await ui.closed).toBe(1);
	expect(terminal.output).toContain("stop");
	expect(terminal.output.at(-1)).toBe("show");
	expect(reportError).toHaveBeenCalledWith(expect.any(AggregateError));
	expect(write).toHaveBeenCalledWith(
		"notagent-lite: Interactive mode cleanup failed (Terminal restoration failed (the drain failed))\n",
	);
});

it.each([200, 15_001])("Fullscreen copies only the changed tail with %i historical messages", async (count) => {
	// The fixture directory lies under the system temp directory. When that is inside a Git work tree, the
	// branch arrives at an unpredictable moment and changes the startup header above the whole history. This
	// test measures streaming only, so it pins the workspace to "no branch".
	const watch = vi.spyOn(gitBranch, "watchGitBranch").mockResolvedValue(undefined);
	try {
		const { runtime, session } = await fixture(
			[fauxAssistantMessage("Bounded fullscreen streaming answer ".repeat(12))],
			{
				models: [{ id: "large-window", contextWindow: 2_000_000 }],
				tokensPerSecond: 2500,
			},
		);
		for (let index = 0; index < count; index++) {
			await session.appendMessage({ role: "user", content: `History row ${index}`, timestamp: index });
		}
		const ui = await run(runtime, { tuiMode: "fullscreen" });
		await ui.see(`History row ${count - 1}`);
		const rowsCopied = ui.app.transcriptRowsCopied;
		const written = ui.app.transcript.stats.rowsWritten;
		ui.terminal.enter("Stream bounded output");
		await ui.see("Bounded fullscreen streaming answer");
		await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
		expect(ui.app.transcriptRowsCopied - rowsCopied).toBeGreaterThan(0);
		expect(ui.app.transcriptRowsCopied - rowsCopied).toBeLessThan(500);
		expect(ui.app.transcript.stats.rowsWritten - written).toBeLessThan(500);
		await ui.quit();
	} finally {
		watch.mockRestore();
	}
});

it("Writes a renderer startup error to stderr after restoring the terminal", async () => {
	const { runtime } = await fixture();
	class BrokenStartup extends RecordingTerminal {
		override start(): void {
			super.start();
			throw new Error("startup stderr fixture");
		}
	}
	const terminal = new BrokenStartup();
	const write = vi.fn((message: string) => {
		expect(message).toContain("startup stderr fixture");
		expect(terminal.output.at(-1)).toBe("show");
		return true;
	});
	const { runInteractiveMode } = await import("../../../src/modes/interactive/index.ts");
	expect(await runInteractiveMode(runtime, { terminal, stderr: { write }, readKeybindings: () => undefined })).toBe(1);
	expect(write).toHaveBeenCalledOnce();
});

it("Fullscreen prompt navigation jumps to the marked user rows", async () => {
	const { runtime, session } = await fixture();
	for (let index = 0; index < 35; index++) {
		await session.appendMessage({ role: "user", content: `Marked message ${index}`, timestamp: index });
	}
	const ui = await run(runtime, { tuiMode: "fullscreen" });
	await ui.see("Marked message 34");
	const renderer = ui.app.tui;
	if (!(renderer instanceof TuiAltScreen)) throw new Error("Expected fullscreen");
	const initial = renderer.viewportTop;
	ui.terminal.key("\x1b[1;5A");
	await vi.waitFor(() => expect(renderer.viewportTop).toBeLessThan(initial));
	const previous = renderer.viewportTop;
	ui.terminal.key("\x1b[1;5B");
	await vi.waitFor(() => expect(renderer.viewportTop).toBeGreaterThan(previous));
	await ui.quit();
});

it.each(["dequeue", "interrupt"] as const)("resubmits text and image-only queued drafts after %s", async (action) => {
	const started = deferred();
	const { runtime, payloads } = await fixture(
		[
			async (...[, options]) => {
				started.resolve();
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("interrupted");
			},
			fauxAssistantMessage("Both images received"),
		],
		{ models: [{ id: "vision", input: ["text", "image"] }], payload: true },
	);
	const images = [
		{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2Ux" },
		{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2Uy" },
	];
	const ui = await run(runtime, { pasteImage: async () => images.shift() });
	ui.terminal.enter("start running");
	await started.promise;
	ui.terminal.key("\x16");
	await ui.see("Image attached (1 pending)");
	ui.terminal.enter("describe both");
	await vi.waitFor(() =>
		expect(runtime.getQueueSnapshot().steering).toEqual([
			{ text: "describe both", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2Ux" }] },
		]),
	);
	await vi.waitFor(() => expect(runtime.pendingMessageCount).toBe(1));
	ui.terminal.key("\x16");
	await vi.waitFor(() => expect(images).toHaveLength(0));
	ui.terminal.queueFollowUp();
	await vi.waitFor(() =>
		expect(runtime.getQueueSnapshot().followUp).toEqual([
			{ text: "", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2Uy" }] },
		]),
	);
	if (action === "dequeue") {
		ui.terminal.dequeue();
		await vi.waitFor(() => expect(runtime.pendingMessageCount).toBe(0));
	}
	ui.terminal.key("\x1b");
	await runtime.waitForIdle();
	await ui.see("describe both");
	ui.terminal.enter("");
	await ui.see("Both images received");
	expect(payloads.at(-1)?.findLast(({ role }) => role === "user")).toMatchObject({
		content: [
			{ type: "text", text: "describe both" },
			{ type: "image", data: "aW1hZ2Ux" },
			{ type: "image", data: "aW1hZ2Uy" },
		],
	});
	await ui.quit();
});

it.each([
	["SIGBREAK", 149],
	["SIGHUP", 129],
] as const)("restores the terminal and unbinds Windows handlers after %s", async (signal, code) => {
	const { runtime } = await fixture();
	const signals = new EventEmitter();
	const ui = await run(runtime, { platform: "win32", signals });
	expect(signals.listenerCount(signal)).toBe(1);
	signals.emit(signal);
	expect(await ui.closed).toBe(code);
	expect(signals.eventNames()).toEqual([]);
	expect(ui.terminal.output).toContain("drain");
	expect(ui.terminal.output.slice(-3)).toEqual(["stop", "\x1b[23;0t", "show"]);
});

it("renders pending write and read-only edit previews before tools execute", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, cwd } = await fixture(
		[
			fauxAssistantMessage([
				fauxToolCall("write", { path: "new.txt", content: "first\nsecond\n\n" }),
				fauxToolCall("edit", { path: "edit.txt", edits: [{ oldText: "original", newText: "replacement" }] }),
				fauxToolCall("edit", { path: "missing.txt", edits: [{ oldText: "old", newText: "new" }] }),
				fauxToolCall("edit", { path: "no-match.txt", edits: [{ oldText: "nope", newText: "new" }] }),
			]),
			fauxAssistantMessage("tools finished"),
		],
		{
			extensions: [
				(pi) => {
					pi.on("tool_call", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		},
	);
	const file = join(cwd, "edit.txt");
	await Promise.all([writeFile(file, "before\noriginal\nafter\n"), writeFile(join(cwd, "no-match.txt"), "different")]);
	const ui = await run(runtime);
	ui.terminal.enter("run file tools");
	await entered.promise;
	try {
		await ui.see("Added 2 lines");
		await ui.see("+2 second");
		await ui.see("-2 original");
		await ui.see("+2 replacement");
		await ui.see("Could not edit file: missing.txt. Error code: ENOENT.");
		await ui.see("Could not find the exact text in no-match.txt");
		await expect(readFile(join(cwd, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(file, "utf8")).toContain("original");
	} finally {
		release.resolve();
	}
	await ui.see("tools finished");
	expect(await readFile(file, "utf8")).toContain("replacement");
	await ui.quit();
});

it("toggles automatic folding from the settings selector and shows an automatic fold in the chat", async () => {
	const { runtime, settings, session } = await fixture();
	const record = { firstEntryId: "a", lastEntryId: "b", summary: "s", steps: 7, foldedTokens: 41000 };
	await session.appendCustomEntry("context_fold", record);
	await session.appendCustomEntry("context_fold", { ...record, steps: 9, automatic: true });
	const ui = await run(runtime);
	await ui.see("Folded 9 finished step(s) automatically, about 41000 tokens");
	expect(ui.screen()).not.toContain("Folded 7");
	ui.terminal.enter("/settings");
	await ui.see("Automatic folding");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(settings.getAutomaticFolding()).toBe(false));
	expect(settings.getContextFolding()).toBe(true);
	ui.terminal.key("\x1b");
	await ui.quit();
});

it("toggles and saves context folding from the settings selector", async () => {
	const { runtime, settings } = await fixture();
	const ui = await run(runtime);
	ui.terminal.enter("/settings");
	await ui.see("Context folding");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(settings.getContextFolding()).toBe(false));
	expect(runtime.getActiveTools()).not.toContain("context_fold");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(settings.getContextFolding()).toBe(true));
	expect(runtime.getActiveTools()).toContain("context_fold");
	ui.terminal.key("\x1b");
	await ui.quit();
});

it("replaces provisional write and edit rows with the arguments actually executed", async () => {
	const entered = deferred();
	const release = deferred();
	const { cwd, runtime } = await fixture(
		[
			fauxAssistantMessage([
				fauxToolCall("write", { path: "proposed-write.txt", content: "proposed payload" }),
				fauxToolCall("edit", {
					path: "proposed-edit.txt",
					edits: [{ oldText: "original", newText: "proposed change" }],
				}),
			]),
			fauxAssistantMessage("Both tools finished."),
		],
		{
			extensions: [
				(pi) => {
					pi.on("tool_call", async (event) => {
						entered.resolve();
						await release.promise;
						if (event.toolName === "write") {
							event.input.path = "actual-write.txt";
							event.input.content = "actual payload";
						} else if (event.toolName === "edit") {
							event.input.path = "actual-edit.txt";
							event.input.edits = [{ oldText: "real original", newText: "actual change" }];
						}
					});
				},
			],
		},
	);
	await writeFile(join(cwd, "proposed-edit.txt"), "original");
	await writeFile(join(cwd, "actual-edit.txt"), "real original");
	const ui = await run(runtime);
	ui.terminal.enter("run file tools");
	await entered.promise;
	try {
		await ui.see("proposed-write.txt");
		await ui.see("proposed change");
	} finally {
		release.resolve();
	}
	await ui.see("Both tools finished.");
	await ui.see("actual payload");
	await ui.see("actual change");
	expect(ui.screen()).toMatch(/actual-write\.txt[\s\S]+actual-edit\.txt/);
	expect(ui.screen()).not.toMatch(/proposed-(?:write|edit)|proposed (?:payload|change)/);
	expect(await readFile(join(cwd, "actual-write.txt"), "utf8")).toBe("actual payload");
	expect(await readFile(join(cwd, "actual-edit.txt"), "utf8")).toBe("actual change");
	expect(await readFile(join(cwd, "proposed-edit.txt"), "utf8")).toBe("original");
	await expect(readFile(join(cwd, "proposed-write.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	await ui.quit();
});

it("shows a promise error that an extension did not catch and goes on", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("still here")], {
		extensions: [
			{
				name: "rejecting",
				factory: (pi) => {
					pi.registerCommand("reject", {
						description: "Rejects later",
						handler: async () => {
							setTimeout(() => void Promise.reject(new Error("extension timer failed")), 0);
						},
					});
				},
			},
		],
	});
	const listeners = process.listeners("unhandledRejection");
	const ui = await run(runtime);
	// Vitest's own listener would report the error as a failure of this file.
	const own = process.listeners("unhandledRejection").filter((listener) => !listeners.includes(listener));
	for (const listener of listeners) process.off("unhandledRejection", listener);
	try {
		expect(own).toHaveLength(1);
		ui.terminal.enter("/reject");
		await ui.see("extension timer failed");
		ui.terminal.enter("hello");
		await ui.see("still here");
		await ui.quit();
	} finally {
		for (const listener of listeners) process.on("unhandledRejection", listener);
	}
});
