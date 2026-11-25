import type {
	AuthInteraction,
	AuthOperationOptions,
	Credential,
	OAuthAuth,
	OAuthLoginCallbacks,
	Provider,
} from "@earendil-works/pi-ai";
import type { ExtensionOAuthConfig, ModelRuntime } from "./types.ts";

export function login(
	runtime: Pick<ModelRuntime, "login">,
	providerId: string,
	callbacks: OAuthLoginCallbacks,
): Promise<Credential> {
	return runtime.login(providerId, "oauth", loginInteraction(callbacks));
}

export function logout(
	runtime: Pick<ModelRuntime, "logout">,
	providerId: string,
	options?: AuthOperationOptions,
): Promise<void> {
	return runtime.logout(providerId, options);
}

export function adaptExtensionOAuth(config: ExtensionOAuthConfig): OAuthAuth {
	return {
		name: config.name,
		isSubscription: config.isSubscription,
		async login(interaction) {
			const credential = await config.login({
				onAuth: (info) => interaction.notify({ type: "auth_url", ...info }),
				onDeviceCode: (info) => interaction.notify({ type: "device_code", ...info }),
				onPrompt: (prompt) => interaction.prompt({ type: "text", ...prompt }),
				onProgress: (message) => interaction.notify({ type: "progress", message }),
				onManualCodeInput: () => interaction.prompt({ type: "manual_code", message: "Paste the authorization code" }),
				onSelect: (prompt) => interaction.prompt({ type: "select", ...prompt }),
				signal: interaction.signal,
			});
			return { ...credential, type: "oauth" };
		},
		async refresh(credential, signal) {
			return { ...(await config.refreshToken(credential, signal)), type: "oauth" };
		},
		async toAuth(credential) {
			return { apiKey: config.getApiKey(credential) };
		},
	};
}

export function loginInteraction(callbacks: OAuthLoginCallbacks): AuthInteraction {
	return {
		signal: callbacks.signal,
		async prompt(prompt) {
			prompt.signal?.throwIfAborted();
			if (prompt.type === "select") {
				const selection = await callbacks.onSelect({ ...prompt, options: [...prompt.options] });
				if (selection === undefined) throw new Error("Login selection cancelled");
				return selection;
			}
			if (prompt.type === "manual_code" && callbacks.onManualCodeInput) return callbacks.onManualCodeInput();
			return callbacks.onPrompt(prompt);
		},
		notify(event) {
			switch (event.type) {
				case "auth_url":
					callbacks.onAuth(event);
					break;
				case "device_code":
					callbacks.onDeviceCode(event);
					break;
				case "info":
				case "progress":
					callbacks.onProgress?.(event.message);
					break;
			}
		},
	};
}

export function oauthProviders(providers: readonly Provider[]): Provider[] {
	return providers.filter((provider) => provider.auth.oauth !== undefined);
}
