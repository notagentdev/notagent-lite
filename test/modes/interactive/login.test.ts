import { readFile } from "node:fs/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultModelPerProvider } from "../../../src/models/index.ts";
import { fixture, required } from "../../core/fixture.ts";
import { start } from "./harness.ts";
import {
	accessToken,
	authorizeUrl,
	deviceCode,
	deviceFixture,
	deviceUrl,
	loginTestTimeoutMs,
	loginWaitOptions,
	oauthFixture,
} from "./oauth-fixture.ts";

let stop: AbortController | undefined;
let closed: Promise<number> | undefined;
afterEach(async () => {
	stop?.abort();
	await closed;
	stop = undefined;
	closed = undefined;
});

async function setup(
	provider: ReturnType<typeof oauthFixture>["provider"],
	browserStarted = true,
	withoutModel = false,
) {
	const { runtime, models, session, settings, model } = await fixture([], {
		persist: true,
		...(withoutModel ? { model: undefined } : {}),
	});
	models.registerProvider(provider);
	await session.appendMessage({ role: "user", content: "Before login", timestamp: Date.now() });
	const openBrowser = vi.fn(async () => browserStarted);
	const copyText = vi.fn(async () => undefined);
	stop = new AbortController();
	const ui = await start(runtime, { openBrowser, copyText, signal: stop.signal }, loginWaitOptions.timeout);
	closed = ui.closed;
	ui.terminal.enter(`/login ${provider.id}`);
	return { ui, models, runtime, settings, model, openBrowser, copyText };
}

describe("interactive login", { timeout: loginTestTimeoutMs }, () => {
	it("opens and copies the linked authorization URL and stores credentials from the HTTP callback", async () => {
		const oauth = oauthFixture();
		const { ui, openBrowser, copyText, models, runtime, model, settings } = await setup(oauth.provider);
		await ui.see("Complete fixture login.");
		await ui.see("paste the code or the full address");
		expect(openBrowser.mock.calls).toEqual([[authorizeUrl]]);
		const rows = ui.app.tui.render(ui.terminal.columns).join("\n");
		expect(rows).toContain(`\x1b]8;;${authorizeUrl}`);
		expect(ui.screen()).toContain(authorizeUrl);
		expect(ui.screen()).not.toContain(oauth.redirect);
		ui.terminal.key("\x19");
		await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith(authorizeUrl), loginWaitOptions);
		const response = await fetch(oauth.callbackUrl, { signal: AbortSignal.timeout(loginWaitOptions.timeout) });
		expect(response.status).toBe(200);
		await response.text();
		await ui.see("Logged in to Fixture OAuth.");
		expect(runtime.model).toEqual(model);
		expect(settings.getDefaultModel()).toBeUndefined();
		expect(ui.screen()).not.toContain(authorizeUrl);
		expect(await models.getAuth(oauth.provider.id)).toMatchObject({ auth: { apiKey: accessToken } });
		const journal = await readFile(required(runtime.sessionFile), "utf8");
		expect(journal).toContain("Before login");
		for (const secret of [authorizeUrl, oauth.redirect, "fixture-code", accessToken])
			expect(journal).not.toContain(secret);
		await ui.quit();
	});

	it("selects the provider default after login without a model and records it in settings and the journal", async () => {
		const oauth = oauthFixture();
		const provider = "anthropic";
		const defaultModel = required(defaultModelPerProvider[provider]);
		const { provider: faux } = fauxProvider({ provider, models: [{ id: "first" }, { id: defaultModel }] });
		const { ui, runtime, settings } = await setup(
			{ ...faux, name: oauth.provider.name, auth: oauth.provider.auth },
			false,
			true,
		);
		expect(runtime.model).toBeUndefined();
		await ui.see("paste the code or the full address");
		ui.terminal.enter("fixture-code");
		await ui.see(`Selected ${provider}/${defaultModel}.`);
		expect(runtime.model).toMatchObject({ provider, id: defaultModel });
		expect(ui.screen().split("\n").at(-1)).toContain(defaultModel);
		await settings.flush();
		expect(settings.getGlobalSettings()).toMatchObject({ defaultProvider: provider, defaultModel });
		const journal = await readFile(required(runtime.sessionFile), "utf8");
		expect(journal).toContain(`"type":"model_change"`);
		expect(journal).toContain(`"modelId":"${defaultModel}"`);
		await ui.quit();
	});

	it("points to the model picker when a successful login has no models to select", async () => {
		const oauth = oauthFixture();
		const provider = { ...oauth.provider, getModels: () => [], getAllModels: () => [] };
		const { ui, runtime, settings } = await setup(provider, false, true);
		await ui.see("paste the code or the full address");
		ui.terminal.enter("fixture-code");
		await ui.see(/No models are available for this provider\. Use \/model to select a model\./);
		expect(runtime.model).toBeUndefined();
		expect(settings.getDefaultModel()).toBeUndefined();
		await ui.quit();
	});

	it("cancels on Escape, stores nothing and immediately reuses the same callback port", async () => {
		const oauth = oauthFixture();
		const { ui, models, openBrowser } = await setup(oauth.provider);
		await ui.see("Complete fixture login.");
		const firstRedirect = oauth.redirect;
		ui.terminal.key("\x1b");
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Log in to Fixture OAuth"), loginWaitOptions);
		expect(oauth.attemptsClosed).toBe(1);
		expect(await models.listCredentials()).not.toContainEqual({ providerId: oauth.provider.id, type: "oauth" });
		ui.terminal.enter(`/login ${oauth.provider.id}`);
		await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2), loginWaitOptions);
		expect(oauth.redirect).toBe(firstRedirect);
		ui.terminal.key("\x1b");
		await vi.waitFor(() => expect(oauth.attemptsClosed).toBe(2), loginWaitOptions);
		await ui.quit();
	});

	it("accepts a pasted redirect URL and allows retrying an unavailable browser opener", async () => {
		const oauth = oauthFixture();
		const { ui, models, openBrowser } = await setup(oauth.provider, false);
		await ui.see("open the URL yourself");
		ui.terminal.key("\x0f");
		await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2), loginWaitOptions);
		ui.terminal.enter(oauth.callbackUrl);
		await ui.see("Logged in to Fixture OAuth.");
		expect(await models.listCredentials()).toContainEqual({ providerId: oauth.provider.id, type: "oauth" });
		expect(ui.screen()).not.toContain(oauth.callbackUrl);
		await ui.quit();
	});

	it("opens the device verification URL, shows updates and copies the user code", async () => {
		const device = deviceFixture();
		const { ui, openBrowser, copyText } = await setup(device.provider);
		await ui.see(deviceCode);
		await ui.see("Use your test account.");
		await ui.see("Waiting for sign-in.");
		await vi.waitFor(() => expect(openBrowser.mock.calls).toEqual([[deviceUrl]]), loginWaitOptions);
		ui.terminal.key("\x04");
		await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith(deviceCode), loginWaitOptions);
		device.finish();
		await ui.see("Logged in to Fixture OAuth.");
		expect(ui.screen()).not.toContain(deviceCode);
		await ui.quit();
	});

	it("keeps text and selection prompts working and dismisses a provider error on a key press", async () => {
		const oauth = oauthFixture(async (interaction) => {
			const selected = await interaction.prompt({
				type: "select",
				message: "Choose an account",
				options: [{ id: "work", label: "Work account" }],
			});
			const input = await interaction.prompt({ type: "text", message: "Account alias", placeholder: "Example" });
			throw new Error(`Sign-in failed for ${selected}/${input}`);
		});
		const { ui } = await setup(oauth.provider);
		await ui.see("Choose an account");
		ui.terminal.key("\r");
		await ui.see("Log in to Fixture OAuth");
		await ui.see("Account alias");
		await ui.see("Example");
		ui.terminal.enter("tester");
		await ui.see("Sign-in failed for work/tester");
		await ui.see("Press any key to close");
		ui.terminal.key("x");
		await vi.waitFor(() => expect(ui.screen()).not.toContain("Sign-in failed for work/tester"), loginWaitOptions);
		await ui.quit();
	});
});
