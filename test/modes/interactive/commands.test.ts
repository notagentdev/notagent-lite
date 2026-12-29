import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Text } from "@notagent-lite/tui";
import { afterEach, expect, it, vi } from "vitest";
import { fixture, required, text } from "../../core/fixture.ts";
import { start } from "./harness.ts";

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

it("opens the model, thinking, settings and theme selectors and applies their choices", async () => {
	const { runtime, settings } = await fixture([], {
		models: [
			{ id: "alpha", reasoning: true },
			{ id: "zeta", reasoning: true },
		],
	});
	const ui = await run(runtime);
	ui.terminal.enter("/model");
	await ui.see("Select model");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.model?.id).toBe("zeta"));
	expect([settings.getDefaultProvider(), settings.getDefaultModel()]).toEqual(["runtime-test", "zeta"]);
	ui.terminal.enter("/thinking");
	await ui.see("Thinking level");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.thinkingLevel).not.toBe("off"));
	ui.terminal.enter("/settings");
	await ui.see("Automatic compaction");
	ui.terminal.key("\r");
	expect(runtime.autoCompactionEnabled).toBe(true);
	ui.terminal.key("\x1b");
	ui.terminal.enter("/theme");
	await ui.see("(current)");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(settings.getThemeSetting()).toMatch(/^(light|dark)$/));
	ui.terminal.enter("/hotkeys");
	await ui.see("Clear editor");
	expect(ui.screen()).not.toContain("app.");
	ui.terminal.enter("/session");
	await ui.see("Session cache hit rate: unavailable");
	await ui.see("Last request cache hit rate: unavailable");
	ui.terminal.enter("/reload");
	await ui.see("Configuration and resources reloaded.");
	await ui.quit();
});

it("names, resumes, navigates, forks and starts a new session through the editor", async () => {
	const { runtime, session } = await fixture(
		[
			fauxAssistantMessage("Answer in primary"),
			fauxAssistantMessage("Later primary answer"),
			fauxAssistantMessage("Alternative answer"),
		],
		{ persist: true },
	);
	const ui = await run(runtime);
	const original = session.getSessionId();
	ui.terminal.enter("primary prompt");
	await ui.see("Answer in primary");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	const earlier = session.getLeafId();
	ui.terminal.enter("later prompt");
	await ui.see("Later primary answer");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	ui.terminal.enter("/name");
	await ui.see("Session name");
	ui.terminal.enter("Primary");
	await ui.see("Session named Primary.");
	ui.terminal.enter("/new");
	await vi.waitFor(() => {
		expect(runtime.isIdle).toBe(true);
		expect(runtime.sessionId).not.toBe(original);
		expect(ui.screen()).not.toContain("Answer in primary");
	});
	ui.terminal.enter("alternate prompt");
	await ui.see("Alternative answer");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	ui.terminal.enter("/resume");
	await ui.see("Resume session");
	ui.terminal.key("\x0e");
	await ui.see("› Primary");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionId).toBe(original));
	await ui.see("Later primary answer");
	ui.terminal.enter("/tree");
	await ui.see("Session tree");
	ui.terminal.key("\x1b[A");
	ui.terminal.key("\x1b[A");
	ui.terminal.key("\r");
	await ui.see("Summarize branch?");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionManager.getLeafId()).toBe(earlier));
	expect(ui.screen()).not.toContain("Later primary answer");
	ui.terminal.enter("/fork");
	await ui.see("Fork from message");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionId).not.toBe(original));
	await ui.see("❯ primary prompt");
	await ui.quit();
});

it("keeps the snapshot on /fork but reads a fresh @reference alongside a literal example", async () => {
	const { cwd, runtime, payloads } = await fixture(
		[fauxAssistantMessage("First reply"), fauxAssistantMessage("Fork reply"), fauxAssistantMessage("Fresh reply")],
		{ persist: true, payload: true },
	);
	const file = join(cwd, "plan.txt");
	await writeFile(file, "old plan");
	const ui = await run(runtime);
	const original = runtime.sessionId;
	const lastPrompt = () => text(payloads.at(-1)?.findLast((message) => message.role === "user"));
	ui.terminal.enter("Read @plan.txt");
	await ui.see("First reply");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	const first = lastPrompt();
	expect(first).toContain("old plan");
	await writeFile(file, "new plan");
	ui.terminal.enter("/fork");
	await ui.see("Fork from message");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionId).not.toBe(original));
	await ui.see("❯ Read @plan.txt");
	ui.terminal.key("\r");
	await ui.see("Fork reply");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	expect(lastPrompt()).toBe(first);
	// Even identical text can be deliberately pasted as an example in a fresh prompt.
	ui.terminal.enter(first);
	await ui.see("Fresh reply");
	expect(lastPrompt()).toBe(`${first}\n\n<file path="plan.txt">\nnew plan\n</file>`);
	await ui.quit();
});

it("passes compact instructions to the runtime and renders the checkpoint or its progress", async () => {
	const { runtime } = await fixture(
		[fauxAssistantMessage("One"), fauxAssistantMessage("Two"), fauxAssistantMessage("Checkpoint body")],
		{
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
		},
	);
	const ui = await run(runtime);
	ui.terminal.enter("First prompt");
	await ui.see("One");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	ui.terminal.enter("Second prompt");
	await ui.see("Two");
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	ui.terminal.enter("/compact Focus on first prompt");
	await vi.waitFor(() =>
		expect(runtime.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(true),
	);
	await ui.see("Compacted");
	await ui.quit();
});

it("logs in through a masked credential prompt and removes the stored credential with confirmation", async () => {
	const { runtime, models } = await fixture([], {
		extensions: [
			(pi) =>
				pi.registerCommand("provider-footer", {
					async handler(args, ctx) {
						expect(args).toBe("");
						ctx.ui.setFooter((tui, theme, data) => {
							const text = new Text("");
							return {
								render(width) {
									text.setText(theme.fg("text", `Provider count: ${data.getAvailableProviderCount()} (${tui.mode})`));
									return text.render(width);
								},
								invalidate: () => text.invalidate(),
							};
						});
					},
				}),
		],
	});
	const faux = fauxProvider({ provider: "login-fixture" });
	models.registerProvider({
		...faux.provider,
		name: "Fixture Login",
		auth: {
			apiKey: {
				name: "Test credential",
				async login(interaction) {
					return { type: "api_key", key: await interaction.prompt({ type: "secret", message: "Fixture credential" }) };
				},
				async resolve({ credential }) {
					return credential?.key ? { auth: { apiKey: credential.key } } : undefined;
				},
			},
		},
	});
	await models.getAvailable("runtime-test");
	const ui = await run(runtime);
	ui.terminal.enter("/provider-footer");
	await ui.see("Provider count: 1");
	ui.terminal.enter("/login");
	await ui.see("Select a provider to log in to");
	for (const key of "Fixture Login") ui.terminal.key(key);
	ui.terminal.key("\r");
	await ui.see("Fixture credential");
	ui.terminal.key("\x1b[200~private-credential\x1b[201~");
	expect(ui.screen()).not.toContain("private-credential");
	ui.terminal.key("\r");
	await ui.see("Logged in to Fixture Login.");
	await ui.see("Provider count: 2");
	expect(await models.listCredentials()).toContainEqual({ providerId: "login-fixture", type: "api_key" });
	ui.terminal.enter("/logout");
	await ui.see(/\n\s*Log out\n/);
	for (const key of "Fixture Login") ui.terminal.key(key);
	ui.terminal.key("\r");
	await ui.see("Remove stored credentials");
	ui.terminal.key("\r");
	await ui.see("Logged out");
	await ui.see("Provider count: 1");
	expect(await models.listCredentials()).not.toContainEqual({ providerId: "login-fixture", type: "api_key" });
	await ui.quit();
});

it("updates provider counts in the same footer when a live catalog adds and removes a provider", async () => {
	let readCount: (() => number) | undefined;
	const { runtime, models } = await fixture([], {
		extensions: [
			(pi) => {
				pi.registerCommand("catalog-footer", {
					async handler(args, ctx) {
						ctx.ui.setFooter((tui, theme, data) => {
							readCount = data.getAvailableProviderCount;
							return new Text(theme.fg("text", `Catalog footer (${tui.mode})`));
						});
					},
				});
			},
		],
	});
	await models.getAvailable("runtime-test");
	const ui = await run(runtime);
	ui.terminal.enter("/catalog-footer");
	await ui.see("Catalog footer");
	expect(readCount?.()).toBe(1);
	const added = fauxProvider({ provider: "live-footer" });
	models.registerNativeProvider(added.provider);
	await models.getAvailable(added.provider.id);
	expect(readCount?.()).toBe(2);
	models.unregisterProvider(added.provider.id);
	expect(readCount?.()).toBe(1);
	await ui.quit();
});

it.each(["summarize", "skip", "custom"] as const)("navigates the tree with the %s summary choice", async (choice) => {
	const { runtime, session } = await fixture([fauxAssistantMessage("First"), fauxAssistantMessage("Second")], {
		settings: { branchSummary: { skipPrompt: choice === "skip" } },
	});
	await runtime.prompt("First prompt");
	const earlier = session.getLeafId();
	await runtime.prompt("Second prompt");
	const navigate = vi
		.spyOn(runtime, "navigateTree")
		.mockResolvedValue({ cancelled: false, editorText: undefined, editorImages: undefined, summaryEntry: undefined });
	const ui = await run(runtime);
	ui.terminal.enter("/tree");
	await ui.see("Session tree");
	ui.terminal.key("\r");
	await ui.see("Already at this point");
	expect(navigate).not.toHaveBeenCalled();

	ui.terminal.enter("/tree");
	await ui.see("Session tree");
	ui.terminal.key("\x1b[A");
	ui.terminal.key("\x1b[A");
	ui.terminal.key("\r");
	if (choice === "skip") {
		await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(earlier));
		expect(ui.screen()).not.toContain("Summarize branch?");
	} else {
		await ui.see("Summarize branch?");
		ui.terminal.key("\x1b");
		await ui.see("Session tree");
		expect(navigate).not.toHaveBeenCalled();
		ui.terminal.key("\r");
		await ui.see("Summarize branch?");
		ui.terminal.key("\x1b[B");
		if (choice === "custom") ui.terminal.key("\x1b[B");
		ui.terminal.key("\r");
		if (choice === "custom") {
			await ui.see("Custom summarization instructions");
			ui.terminal.key("\x1b");
			await ui.see("Session tree");
			expect(navigate).not.toHaveBeenCalled();
			ui.terminal.key("\r");
			await ui.see("Summarize branch?");
			ui.terminal.key("\x1b[B");
			ui.terminal.key("\x1b[B");
			ui.terminal.key("\r");
			await ui.see("Custom summarization instructions");
			ui.terminal.enter("Preserve decisions");
		}
		await vi.waitFor(() =>
			expect(navigate).toHaveBeenCalledWith(
				earlier,
				choice === "custom" ? { summarize: true, customInstructions: "Preserve decisions" } : { summarize: true },
			),
		);
	}
	await ui.quit();
});

it("reports exhaustion once after three retries", async () => {
	const error = "503 service unavailable";
	const { runtime, faux } = await fixture(
		Array.from({ length: 4 }, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: error })),
		{ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } },
	);
	const ui = await run(runtime);
	ui.terminal.enter("Retry this");
	await vi.waitFor(() => expect(faux.state.callCount).toBe(4));
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	const lines = ui
		.screen()
		.split("\n")
		.map((line) => line.trim());
	expect(lines.filter((line) => line === `Error: Retry failed after 3 attempts: ${error}`)).toHaveLength(1);
	expect(lines.filter((line) => line === `Error: ${error}`)).toHaveLength(4);
	await ui.quit();
});

it("puts a prompt that could not be saved back into the editor and sends it once saving works", async () => {
	const { runtime, session, faux } = await fixture([fauxAssistantMessage("First"), fauxAssistantMessage("Second")], {
		persist: true,
	});
	await runtime.prompt("First prompt");
	const path = required(session.getSessionFile());
	const ui = await run(runtime);
	await rename(path, `${path}.away`);
	ui.terminal.enter("Precious prompt");
	await ui.see(/Could not save the prompt: .*ENOENT.*\(text back in\s+editor\)/s);
	await ui.see(/\n❯ Precious prompt\s*\n/);
	expect(faux.state.callCount).toBe(1);

	await rename(`${path}.away`, path);
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(faux.state.callCount).toBe(2));
	await vi.waitFor(() => expect(runtime.isIdle).toBe(true));
	expect(session.buildSessionContext().messages.filter(({ role }) => role === "user")).toHaveLength(2);
	await ui.quit();
});

it("restores the original draft and clipboard attachment when a prompt hook denies submission", async () => {
	const { runtime, faux } = await fixture([fauxAssistantMessage("Image received")], {
		models: [{ id: "vision", input: ["text", "image"] }],
		hooks: [
			{
				event: "UserPromptSubmit",
				source: "test hook",
				timeout_ms: 2000,
				command:
					'let text = ""; process.stdin.on("data", chunk => text += chunk); process.stdin.on("end", () => { if (JSON.parse(text).prompt === "denied request") console.log(JSON.stringify({hook_output:{decision:"deny",reason:"Fixture hook denied the prompt"}})); });',
			},
		],
	});
	const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
	const ui = await run(runtime, { pasteImage: async () => image });
	ui.terminal.key("\x16");
	await ui.see("Image attached");
	ui.terminal.enter("denied request");
	await ui.see("Fixture hook denied the prompt (text back in editor)");
	await ui.see(/\n❯ denied request\s*\n/);
	expect(runtime.messages.some(({ role }) => role === "user")).toBe(false);
	expect(faux.state.callCount).toBe(0);

	ui.terminal.key("\x15");
	ui.terminal.enter("allowed request");
	await ui.see("Image received");
	const submitted = runtime.messages.find(({ role }) => role === "user");
	if (submitted?.role !== "user") throw new Error("Expected the retried prompt in the journal");
	expect(submitted.content).toContainEqual(image);
	await ui.quit();
});

it("shows rebound shortcuts by purpose and keeps dialog shortcuts under the dialog name", async () => {
	const { runtime } = await fixture();
	const ui = await run(runtime, {
		readKeybindings: () => ({ "app.clear": "ctrl+u", "app.tree.editLabel": "ctrl+b", "app.session.tree": "ctrl+j" }),
	});
	ui.terminal.enter("/hotkeys");
	await ui.see(/Ctrl\+U\s+Clear editor/);
	const screen = ui.screen();
	expect(screen).toMatch(/Sessions\n[^\n]*Ctrl\+J\s+Open session tree/);
	expect(screen).toMatch(/Session tree \(\/tree\)[\s\S]*Ctrl\+B\s+Edit tree label/);
	expect(screen).not.toMatch(/\b(?:app|tui)\./);
	await ui.quit();
});

it("saves the model chosen by name or by the cycle keys as the global default", async () => {
	const { runtime, settings } = await fixture([], { models: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }] });
	const ui = await run(runtime);
	ui.terminal.enter("/model runtime-test/gamma");
	await vi.waitFor(() => expect(settings.getDefaultModel()).toBe("gamma"));
	ui.terminal.key("\x10");
	await vi.waitFor(() => expect(runtime.model?.id).toBe("alpha"));
	expect([settings.getDefaultProvider(), settings.getDefaultModel()]).toEqual(["runtime-test", "alpha"]);
	await ui.quit();
});

it("explains when the selected model cannot reason", async () => {
	const { runtime } = await fixture([], { models: [{ id: "plain", reasoning: false }] });
	const ui = await run(runtime);
	ui.terminal.key("\x1b[Z");
	await ui.see("This model does not support thinking.");
	await ui.quit();
});

it("offers login from an empty model selector and starts with zero context when no model is set", async () => {
	const { runtime } = await fixture([], { model: undefined });
	vi.spyOn(runtime.modelRuntime, "getAvailable").mockResolvedValue([]);
	const ui = await run(runtime);
	expect(ui.screen()).toContain("0.0%/0");
	ui.terminal.enter("/model");
	await ui.see("No models available. Use /login to add provider credentials.");
	ui.terminal.key("\x1b");
	await ui.quit();
});

it("reports the session cache hit rate and the current branch's last request rate separately", async () => {
	const { runtime, session } = await fixture();
	const first = fauxAssistantMessage("First");
	await session.appendMessage({
		...first,
		usage: { ...first.usage, input: 100, cacheRead: 0, cacheWrite: 0 },
	});
	const second = fauxAssistantMessage("Second");
	const earlier = await session.appendMessage({
		...second,
		usage: { ...second.usage, input: 10, cacheRead: 80, cacheWrite: 10 },
	});
	const third = fauxAssistantMessage("Other branch");
	await session.appendMessage({
		...third,
		usage: { ...third.usage, input: 100, cacheRead: 0, cacheWrite: 0 },
	});
	await runtime.navigateTree(earlier);
	const ui = await run(runtime);
	await ui.see("CHR80.0%");
	ui.terminal.enter("/session");
	await ui.see("Session cache hit rate: 26.7%");
	await ui.see("Last request cache hit rate: 80.0%");
	await ui.quit();
});

it.each([false, true])(
	"shows an informational notice when manual compaction is unavailable (compacted: %s)",
	async (compacted) => {
		const { runtime, session } = await fixture();
		const message = compacted ? "Already compacted" : "Nothing to compact (session too small)";
		if (compacted) await session.appendCompaction("Previous checkpoint", null, 100);
		const ui = await run(runtime);
		ui.terminal.enter("/compact");
		await ui.see(message);
		expect(ui.screen()).not.toContain(`Error: ${message}`);
		await ui.quit();
	},
);

it.each(["new", "resume"] as const)(
	"warns when /%s switches to a session without an available model",
	async (command) => {
		const { runtime, models } = await fixture([fauxAssistantMessage("Saved answer")], { persist: true });
		await runtime.prompt("Save this session");
		await runtime.setSessionName("Saved session");
		if (command === "resume") await runtime.newSession();

		const ui = await run(runtime);
		expect(runtime.model).toBeDefined();
		vi.spyOn(models, "getModel").mockReturnValue(undefined);
		ui.terminal.enter(`/${command}`);
		if (command === "resume") {
			await ui.see("Saved session");
			ui.terminal.key("\r");
		}
		await vi.waitFor(() => expect(runtime.model).toBeUndefined());
		await ui.see("Warning: No model selected. Use /model to select a model or /login to configure credentials.");
		await ui.quit();
	},
);

it("lists shared selection keys once and keeps dialog-specific hotkeys", async () => {
	const { runtime } = await fixture();
	const ui = await run(runtime);
	ui.terminal.enter("/hotkeys");
	await ui.see("Selection dialogs");
	const screen = ui.screen();
	for (const description of [
		"Move selection up",
		"Move selection down",
		"Selection page up",
		"Selection page down",
		"Confirm selection",
		"Cancel selection",
	]) {
		expect(screen.split(description)).toHaveLength(2);
	}
	expect(screen).toContain("Select model (/model)");
	expect(screen).toContain("Switch between scoped and all models");
	expect(screen).toContain("Switch between current directory and all sessions");
	expect(screen).toContain("Session tree (/tree)");
	await ui.quit();
});

it("says the refused prompt is back in the editor when no model is selected", async () => {
	const { runtime } = await fixture([], { model: undefined });
	const ui = await run(runtime);
	ui.terminal.enter("unsent prompt");
	await ui.see("Error: No model selected (text back in editor)");
	await ui.see(/\n❯ unsent prompt\s*\n/);
	await ui.quit();
});

it("saves experimental choices immediately and updates the footer only for a new session", async () => {
	const { runtime, settings } = await fixture();
	const ui = await run(runtime);
	ui.terminal.enter("/experimental");
	await ui.see("Experimental features");
	await ui.see(/compactPrompt\s+off/);
	await ui.see("A model that ignores batching guidance");
	ui.terminal.key("\r");
	await ui.see(/compactPrompt\s+on/);
	await ui.see("Use /new");
	await settings.flush();
	expect(settings.getGlobalSettings().experimental).toMatchObject({ compactPrompt: true });
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	ui.terminal.key("\x1b");
	await vi.waitFor(() => expect(ui.screen()).not.toContain("Experimental features"));
	ui.terminal.enter("/reload");
	await ui.see("Configuration and resources reloaded.");
	expect(runtime.experimentalFeatureCount).toBe(0);
	expect(ui.screen()).not.toContain("exp 2");
	ui.terminal.enter("/new");
	await ui.see("exp 2");
	ui.terminal.enter("/experimental");
	await ui.see(/compactPrompt\s+on/);
	ui.terminal.key("\r");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	ui.terminal.key("\x1b");
	await vi.waitFor(() => expect(ui.screen()).not.toContain("Experimental features"));
	expect(runtime.experimentalFeatureCount).toBe(2);
	ui.terminal.enter("/new");
	await vi.waitFor(() => {
		expect(runtime.experimentalFeatureCount).toBe(0);
		expect(ui.screen()).not.toContain("exp 2");
	});
	await ui.quit();
});

it("warns about an invalid keybindings.json at startup and on /reload and keeps the default keybindings", async () => {
	const { runtime, cwd } = await fixture([]);
	const path = join(cwd, "keybindings.json");
	await writeFile(path, '{ "app.clear": "ctrl+u", }');
	const reloads = vi.spyOn(runtime, "reload");
	const ui = await run(runtime, { readKeybindings: undefined, keybindingsPath: path });
	await ui.see("Using the default keybindings.");
	expect(ui.screen()).toContain("keybindings.json");
	await writeFile(path, '{ "app.clear": "ctrl+u" ');
	ui.terminal.enter("/reload");
	// The invalid file no longer stops the reload of everything else.
	await ui.see("Configuration and resources reloaded.");
	expect(reloads).toHaveBeenCalledTimes(1);
	await ui.quit();
});

it("puts the image of the forked prompt back into the draft", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer")], {
		models: [{ id: "vision", input: ["text", "image"] }],
	});
	const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
	await runtime.prompt("look here", { images: [image] });
	const ui = await run(runtime);
	ui.terminal.enter("/fork");
	await ui.see("Fork from message");
	ui.terminal.key("\r");
	await ui.see("Image attached (1 pending)");
	await ui.see(/\n❯ look here\s*\n/);
	ui.terminal.key("\r");
	await ui.see("Second answer");
	const submitted = runtime.messages.find(({ role }) => role === "user");
	if (submitted?.role !== "user") throw new Error("Expected the resubmitted prompt");
	expect(submitted.content).toContainEqual(image);
	await ui.quit();
});
