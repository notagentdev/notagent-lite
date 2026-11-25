import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxProvider, InMemoryCredentialStore, type OAuthCredential } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsManager } from "../../../src/config/index.ts";
import { createSessionRuntime, type SessionRuntime } from "../../../src/core/index.ts";
import { ModelRuntime } from "../../../src/models/index.ts";
import { ResourceLoader } from "../../../src/resources/index.ts";
import { SessionManager } from "../../../src/session/index.ts";
import { deferred, fixture, required } from "../../core/fixture.ts";
import { start, wrappedText } from "./harness.ts";

const warning =
	"Warning: Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in /settings.";
const warningStart = "Anthropic subscription auth is active.";
const subscriptionToken = "sk-ant-oat-fixture";
const modelId = "fixture-claude";
let stop: AbortController | undefined;
let closed: Promise<number> | undefined;
let runtime: SessionRuntime | undefined;

afterEach(async () => {
	stop?.abort();
	await closed;
	await runtime?.dispose();
	stop = undefined;
	closed = undefined;
	runtime = undefined;
});

async function setup(
	options: {
		startOnAnthropic?: boolean;
		signedIn?: boolean;
		env?: Record<string, string>;
		warningEnabled?: boolean;
		runtimeKey?: string;
	} = {},
) {
	const { cwd, shell, faux } = await fixture();
	const anthropic = fauxProvider({ provider: "anthropic", models: [{ id: modelId }] });
	const credential: OAuthCredential = {
		type: "oauth",
		access: "fixture-oauth-access",
		refresh: "fixture-oauth-refresh",
		expires: Date.now() + 60 * 60_000,
	};
	const provider = {
		...anthropic.provider,
		name: "Anthropic",
		auth: {
			apiKey: anthropicProvider().auth.apiKey,
			oauth: {
				name: "Anthropic subscription",
				isSubscription: true,
				async login() {
					return credential;
				},
				async refresh(stored: OAuthCredential) {
					return stored;
				},
				async toAuth(stored: OAuthCredential) {
					return { apiKey: stored.access };
				},
			},
		},
	};
	const credentials = new InMemoryCredentialStore();
	if (options.signedIn) await credentials.modify("anthropic", async () => credential);
	const models = await ModelRuntime.create({
		credentials,
		providerFactories: { anthropic: () => provider, [faux.provider.id]: () => faux.provider },
		authContext: { env: async (name) => options.env?.[name], fileExists: async () => false },
	});
	if (options.runtimeKey) await models.setRuntimeApiKey("anthropic", options.runtimeKey);
	const settings = await SettingsManager.create(cwd, cwd);
	if (options.warningEnabled !== undefined) settings.setAnthropicExtraUsageWarning(options.warningEnabled);
	const model = options.startOnAnthropic === false ? faux.getModel() : anthropic.getModel();
	runtime = await createSessionRuntime({
		model,
		models,
		settings,
		shell,
		resources: new ResourceLoader({ cwd, agentDir: cwd }),
		session: SessionManager.inMemory(cwd),
	});
	stop = new AbortController();
	const ui = await start(runtime, { signal: stop.signal });
	closed = ui.closed;
	return { ui, settings, cwd, models, otherModel: faux.getModel() };
}

it("shows the exact warning once at startup with an Anthropic subscription sign-in", async () => {
	const { ui } = await setup({ signedIn: true });
	expect(ui.screen()).toMatch(wrappedText(warning));
	expect(ui.screen().split(warningStart)).toHaveLength(2);
	await ui.quit();
});

it.each(["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"])(
	"warns at startup when an Anthropic subscription token is supplied via %s",
	async (variable) => {
		const { ui } = await setup({ env: { [variable]: subscriptionToken } });
		expect(ui.screen()).toMatch(wrappedText(warning));
		await ui.quit();
	},
);

it.each([
	{ env: { ANTHROPIC_API_KEY: "sk-ant-api-fixture" } },
	{ signedIn: true, runtimeKey: "sk-ant-api-fixture" },
	{ signedIn: true, warningEnabled: false },
])("suppresses the warning for an API key, an API key override, or a disabled setting (%#)", async (options) => {
	const { ui } = await setup(options);
	expect(ui.screen()).not.toContain(warningStart);
	await ui.quit();
});

it("waits until a switch to Anthropic and shows the warning once across later switches", async () => {
	const { ui, otherModel } = await setup({ signedIn: true, startOnAnthropic: false });
	expect(ui.screen()).not.toContain(warningStart);
	ui.terminal.enter(`/model anthropic/${modelId}`);
	await ui.seeWrapped(warning);
	ui.terminal.enter(`/model ${otherModel.provider}/${otherModel.id}`);
	await vi.waitFor(() => expect(runtime?.model?.id).toBe(otherModel.id));
	ui.terminal.enter(`/model anthropic/${modelId}`);
	await vi.waitFor(() => expect(runtime?.model?.id).toBe(modelId));
	expect(ui.screen().split(warningStart)).toHaveLength(2);
	await ui.quit();
});

it("discards an auth check that finishes after switching away from Anthropic", async () => {
	const { ui, models, otherModel } = await setup({
		startOnAnthropic: false,
		env: { ANTHROPIC_OAUTH_TOKEN: subscriptionToken },
	});
	const entered = deferred();
	const release = deferred();
	const getAuth = models.getAuth.bind(models);
	const auth = vi.spyOn(models, "getAuth").mockImplementation(async (model, overrides) => {
		if (typeof model !== "string") return getAuth(model, overrides);
		if (model === "anthropic") {
			entered.resolve();
			await release.promise;
		}
		return getAuth(model, overrides);
	});
	try {
		ui.terminal.enter(`/model anthropic/${modelId}`);
		await entered.promise;
		ui.terminal.enter(`/model ${otherModel.provider}/${otherModel.id}`);
		await vi.waitFor(() => expect(runtime?.model?.id).toBe(otherModel.id));
	} finally {
		release.resolve();
	}
	const checkIndex = auth.mock.calls.findIndex(([model]) => typeof model === "string");
	await required(auth.mock.results[checkIndex]).value;
	expect(ui.screen()).not.toContain(warningStart);
	ui.terminal.enter(`/model anthropic/${modelId}`);
	await ui.seeWrapped(warning);
	expect(ui.screen().split(warningStart)).toHaveLength(2);
	await ui.quit();
});

it("explains a failed auth lookup without displaying credential details", async () => {
	const { ui, models } = await setup({
		startOnAnthropic: false,
		env: { ANTHROPIC_API_KEY: "sk-ant-api-fixture" },
	});
	const getAuth = models.getAuth.bind(models);
	vi.spyOn(models, "getAuth").mockImplementation(async (model, overrides) => {
		if (typeof model !== "string") return getAuth(model, overrides);
		throw new Error("secret fixture");
	});
	ui.terminal.enter(`/model anthropic/${modelId}`);
	await ui.see("Unable to check Anthropic credentials for extra usage billing.");
	expect(ui.screen()).not.toContain("secret fixture");
	expect(ui.screen()).not.toContain(warningStart);
	await ui.quit();
});

it("warns after signing in with Anthropic while its model is already selected, once across repeated logins", async () => {
	const { ui } = await setup({ env: { ANTHROPIC_API_KEY: "sk-ant-api-fixture" } });
	expect(ui.screen()).not.toContain(warningStart);
	for (const count of [1, 2]) {
		ui.terminal.enter("/login anthropic");
		await ui.see("Sign in with OAuth");
		ui.terminal.key("\r");
		await vi.waitFor(() => expect(ui.screen().split("Logged in to Anthropic.")).toHaveLength(count + 1));
		await ui.seeWrapped(warning);
	}
	expect(ui.screen().split(warningStart)).toHaveLength(2);
	await ui.quit();
});

it("shows the Anthropic warning setting and saves the changed value to disk", async () => {
	const { ui, settings, cwd } = await setup();
	ui.terminal.enter("/settings");
	await ui.see(/Anthropic extra usage\s+true/);
	ui.terminal.key("Anthropic");
	await ui.see("Warn when Anthropic subscription auth may use paid extra usage");
	ui.terminal.key("\r");
	await ui.see(/Anthropic extra usage\s+false/);
	await settings.flush();
	expect(JSON.parse(await readFile(join(cwd, "settings.json"), "utf8"))).toMatchObject({
		warnings: { anthropicExtraUsage: false },
	});
	expect((await SettingsManager.create(cwd, cwd)).getAnthropicExtraUsageWarning()).toBe(false);
	ui.terminal.key("\x1b");
	await ui.quit();
});
