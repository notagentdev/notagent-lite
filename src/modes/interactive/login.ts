import { type Component, Input, Text } from "@better-pi/tui";
import type { AuthEvent, AuthPrompt, AuthType } from "@earendil-works/pi-ai";
import type { SessionRuntime } from "../../core/index.ts";
import type { ExtensionUIContext } from "../../extensions/index.ts";
import {
	createLoginSelector,
	type DialogContext,
	InputDialog,
	ListSelector,
	type LoginProvider,
} from "../../ui/index.ts";
import type { Notices } from "./notices.ts";

interface AuthHost {
	runtime: SessionRuntime;
	context(): DialogContext;
	choose<T>(factory: (done: (value?: T) => void) => Component, signal?: AbortSignal): Promise<T | undefined>;
	ui: ExtensionUIContext;
	notices: Notices;
	signal: AbortSignal;
	credentialsChanged(): void;
}

function present(event: AuthEvent, notices: Notices): void {
	switch (event.type) {
		case "auth_url":
			notices.show([event.url, event.instructions].filter(Boolean).join("\n"));
			break;
		case "device_code":
			notices.show(`Open ${event.verificationUri} and enter ${event.userCode}`);
			break;
		case "info":
			notices.show(
				[event.message, ...(event.links ?? []).map(({ url, label }) => (label ? `${label}: ${url}` : url))].join("\n"),
			);
			break;
		case "progress":
			notices.show(event.message);
			break;
	}
}

function secretInput(prompt: AuthPrompt, done: (value?: string) => void): Component {
	const field = new Input();
	field.onSubmit = done;
	field.onEscape = () => done();
	const label = new Text(prompt.message);
	return {
		handleInput: (data) => field.handleInput(data),
		render: (width) => [
			...label.render(width),
			...new Text(
				field.getValue() ? "Secret entered. Press Enter to submit." : "Enter the secret and press Enter.",
			).render(width),
		],
		invalidate: () => label.invalidate(),
	};
}

export function authCommands(host: AuthHost) {
	const chooseProvider = (providers: LoginProvider[]) =>
		host.choose<LoginProvider>((done) =>
			createLoginSelector(host.context(), { providers, onSelect: done, onCancel: () => done() }),
		);
	const promptUser = async (prompt: AuthPrompt): Promise<string> => {
		const signal = prompt.signal ? AbortSignal.any([host.signal, prompt.signal]) : host.signal;
		signal.throwIfAborted();
		const context = host.context();
		const value =
			prompt.type === "select"
				? await host.choose<string>(
						(done) =>
							new ListSelector(context, {
								title: prompt.message,
								items: prompt.options,
								label: (item) => item.label,
								detail: (item) => item.description,
								onSelect: (item) => done(item.id),
								onCancel: () => done(),
							}),
						signal,
					)
				: prompt.type === "secret"
					? await host.choose<string>((done) => secretInput(prompt, done), signal)
					: await host.choose<string>(
							(done) =>
								new InputDialog(context, {
									title: prompt.message,
									placeholder: prompt.placeholder,
									signal,
									onDone: done,
								}),
						);
		signal.throwIfAborted();
		if (value === undefined) throw new Error("Login cancelled");
		return value;
	};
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
			await models.login(id, type, {
				signal: host.signal,
				prompt: promptUser,
				notify: (event) => present(event, host.notices),
			});
			host.credentialsChanged();
			host.notices.show(`Logged in to ${provider.name}.`);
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
