import { Text } from "@better-pi/tui";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "../../core/fixture.ts";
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
	await ui.see("app.tools.expand");
	ui.terminal.enter("/session");
	await ui.see("Cache hit rate: unavailable");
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
	await ui.see("Primary");
	ui.terminal.key("P");
	ui.terminal.key("r");
	ui.terminal.key("i");
	ui.terminal.key("\r");
	await vi.waitFor(() => expect(runtime.sessionId).toBe(original));
	await ui.see("Later primary answer");
	ui.terminal.enter("/tree");
	await ui.see("Session tree");
	ui.terminal.key("\x1b[A");
	ui.terminal.key("\x1b[A");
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
