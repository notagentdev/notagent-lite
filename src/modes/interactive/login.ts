import type { AuthEvent, AuthPrompt, AuthType } from "@earendil-works/pi-ai";
import type { Component } from "@notagent-lite/tui";
import type { SessionRuntime } from "../../core/index.ts";
import type { ExtensionUIContext } from "../../extensions/index.ts";
import { defaultModelPerProvider, recommendedModel, resolveModelScopeFromModels } from "../../models/index.ts";
import {
	createLoginSelector,
	type DialogContext,
	ListSelector,
	LoginDialog,
	type LoginProvider,
} from "../../ui/index.ts";
import { errorText, type Notices } from "./notices.ts";

interface AuthHost {
	runtime: SessionRuntime;
	context(): DialogContext;
	choose<T>(factory: (done: (value?: T) => void) => Component, signal?: AbortSignal): Promise<T | undefined>;
	ui: ExtensionUIContext;
	notices: Notices;
	signal: AbortSignal;
	credentialsChanged(): void;
	changed(): void;
	openBrowser(url: string): Promise<boolean>;
	copyText(text: string): Promise<void>;
}

function present(event: AuthEvent, dialog: LoginDialog): void {
	switch (event.type) {
		case "auth_url":
			dialog.showAuth(event.url, event.instructions);
			break;
		case "device_code":
			dialog.showDeviceCode(event.verificationUri, event.userCode);
			break;
		case "info":
			dialog.showProgress(
				[event.message, ...(event.links ?? []).map(({ url, label }) => (label ? `${label}: ${url}` : url))].join("\n"),
			);
			break;
		case "progress":
			dialog.showProgress(event.message);
			break;
	}
}

async function promptUser(host: AuthHost, dialog: LoginDialog, prompt: AuthPrompt, loginSignal: AbortSignal) {
	const signal = prompt.signal ? AbortSignal.any([loginSignal, prompt.signal]) : loginSignal;
	signal.throwIfAborted();
	if (prompt.type === "manual_code") {
		const input = await dialog.requestInput(prompt.message, {
			hint: "After signing in, paste the code or the full address your browser was redirected to.",
			signal,
		});
		return input.trim();
	}
	if (prompt.type !== "select") {
		return dialog.requestInput(prompt.message, {
			placeholder: prompt.placeholder,
			secret: prompt.type === "secret",
			signal,
		});
	}
	const value = await host.choose<string>(
		(done) =>
			new ListSelector(host.context(), {
				title: prompt.message,
				items: prompt.options,
				label: (item) => item.label,
				detail: (item) => item.description,
				onSelect: (item) => done(item.id),
				onCancel: () => {
					dialog.cancel();
					done();
				},
			}),
		signal,
	);
	signal.throwIfAborted();
	if (value === undefined) {
		dialog.cancel();
		throw dialog.signal.reason;
	}
	return value;
}

async function completeLogin(runtime: SessionRuntime, provider: string, name: string): Promise<string> {
	const action = `Logged in to ${name}`;
	const success = `${action}.`;
	if (runtime.model) return success;

	const settings = runtime.settingsManager;
	const saved = settings.getDefaultProvider() === provider ? settings.getDefaultModel() : undefined;
	const defaultModel =
		saved ??
		recommendedModel(runtime.modelRuntime, provider) ??
		(Object.hasOwn(defaultModelPerProvider, provider) ? defaultModelPerProvider[provider] : undefined);
	if (!defaultModel)
		return `${action}, but no default model is configured for provider "${provider}". Use /model to select a model.`;
	const available = runtime.modelRuntime.getAvailableSnapshot();
	const patterns = settings.getEnabledModels() ?? [];
	const scope = patterns.length ? resolveModelScopeFromModels(patterns, available).scopedModels : runtime.scopedModels;
	const matchesDefault = (model: (typeof available)[number]) =>
		model.provider === provider && model.id === defaultModel;
	const scopeAllowsDefault = patterns.length || scope.length ? scope.some(({ model }) => matchesDefault(model)) : true;
	const model = scopeAllowsDefault ? available.find(matchesDefault) : undefined;
	if (!model)
		return `${action}, but its default model "${defaultModel}" is not available. Use /model to select a model.`;
	try {
		await runtime.setModel(model, { persist: true });
		return `${success} Selected ${model.provider}/${model.id}.`;
	} catch (error) {
		return `${success} Could not select ${model.provider}/${model.id}: ${errorText(error)}. Use /model to select a model.`;
	}
}

async function runLogin(host: AuthHost, id: string, name: string, type: AuthType): Promise<void> {
	let dialog: LoginDialog | undefined;
	let flow: Promise<void> | undefined;
	let settled = false;
	try {
		await host.choose<void>((done) => {
			const login = new LoginDialog(host.context(), {
				providerName: name,
				hyperlinks: true,
				onDismiss: () => done(),
				openBrowser: host.openBrowser,
				copyText: host.copyText,
				onChange: host.changed,
			});
			dialog = login;
			const signal = AbortSignal.any([host.signal, login.signal]);
			flow = Promise.resolve().then(async () => {
				try {
					await host.runtime.modelRuntime.login(id, type, {
						signal,
						prompt: (prompt) => promptUser(host, login, prompt, signal),
						notify: (event) => {
							if (!settled && !signal.aborted) present(event, login);
						},
					});
				} catch (error) {
					settled = true;
					if (signal.aborted) done();
					else login.showError(errorText(error));
					return;
				}
				if (signal.aborted) {
					settled = true;
					done();
					return;
				}
				const message = await completeLogin(host.runtime, id, name);
				settled = true;
				done();
				host.credentialsChanged();
				host.notices.show(message);
			});
			return login;
		}, host.signal);
	} finally {
		if (!settled) dialog?.cancel();
		await flow;
	}
}

export function authCommands(host: AuthHost) {
	const chooseProvider = (providers: LoginProvider[]) =>
		host.choose<LoginProvider>((done) =>
			createLoginSelector(host.context(), { providers, onSelect: done, onCancel: () => done() }),
		);
	return {
		async login(args: string) {
			const models = host.runtime.modelRuntime;
			const providers = models.getProviders().filter(({ auth }) => auth.oauth || auth.apiKey?.login);
			const choices: LoginProvider[] = providers.map(({ id, name }) => {
				const { source, configured } = models.getProviderAuthStatus(id);
				const state = configured
					? source === "environment"
						? "environment"
						: "configured"
					: source === "stored"
						? "unresolved"
						: "not-configured";
				return { id, name, state };
			});
			const id = args || (await chooseProvider(choices))?.id;
			if (!id) return;
			const provider = providers.find((entry) => entry.id === id);
			if (!provider) throw new Error(`Provider ${id} does not offer interactive login`);
			const types: AuthType[] = [];
			if (provider.auth.oauth) types.push("oauth");
			if (provider.auth.apiKey?.login) types.push("api_key");
			const type =
				types.length === 1
					? types[0]
					: await host.choose<AuthType>(
							(done) =>
								new ListSelector(host.context(), {
									title: `Log in to ${provider.name}`,
									items: types,
									label: (type) => (type === "oauth" ? "Sign in with OAuth" : "Enter API key"),
									onSelect: done,
									onCancel: () => done(),
								}),
						);
			if (!type) return;
			await runLogin(host, id, provider.name, type);
		},
		async logout(args: string) {
			const models = host.runtime.modelRuntime;
			const stored = await models.listCredentials({ signal: host.signal });
			if (!stored.length) return host.notices.show("No stored provider credentials.");
			const choices: LoginProvider[] = stored.map(({ providerId: id }) => ({
				id,
				name: models.getProvider(id)?.name ?? id,
				state: "configured",
			}));
			const id =
				args ||
				(await host.choose<string>(
					(done) =>
						new ListSelector(host.context(), {
							title: "Log out",
							items: choices,
							label: ({ name }) => name,
							searchable: true,
							onSelect: ({ id }) => done(id),
							onCancel: () => done(),
						}),
				));
			if (!id) return;
			if (!stored.some(({ providerId }) => providerId === id)) throw new Error(`No stored credentials for ${id}`);
			if (!(await host.ui.confirm("Log out", `Remove stored credentials for ${id}?`))) return;
			await models.logout(id, { signal: host.signal });
			host.credentialsChanged();
			host.notices.show(`Logged out of ${id}.`);
		},
	};
}
