import { fauxProvider, type OAuthAuth, type OAuthCredential } from "@earendil-works/pi-ai";
// The pinned pi-ai version keeps these helpers internal to the provider implementations.
import {
	startOAuthCallbackServer,
	waitForCallbackOrManualInput,
} from "../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/callback-server.js";

export const authorizeUrl = "https://example.test/oauth/authorize?state=fixture-state";
export const promptMessage = "Complete login in your browser, or paste the authorization code / redirect URL here:";
export const deviceUrl = "https://example.test/device";
export const deviceCode = "TEST-1234";
export const accessToken = "fixture-access-token";

export const loginWaitOptions = { timeout: 20_000 };
export const loginTestTimeoutMs = 90_000;

function credential(code: string): OAuthCredential {
	if (code !== "fixture-code") throw new Error("Unexpected authorization code");
	return {
		type: "oauth",
		access: accessToken,
		refresh: "fixture-refresh-token",
		expires: Date.now() + 60 * 60_000,
	};
}

export function oauthFixture(override?: OAuthAuth["login"]) {
	let redirect = "";
	let port = 0;
	let attemptsClosed = 0;
	const login: OAuthAuth["login"] =
		override ??
		(async (interaction) => {
			const server = await startOAuthCallbackServer({
				providerName: "Fixture OAuth",
				host: "127.0.0.1",
				port,
				path: "/auth/callback",
				state: "fixture-state",
				signal: interaction.signal,
				// The test drives completion or cancellation. This is a leak backstop.
				timeoutMs: 120_000,
				complete: async (code) => credential(code),
			});
			try {
				redirect = server.redirectUri;
				port = Number(new URL(redirect).port);
				interaction.notify({ type: "auth_url", url: authorizeUrl, instructions: "Complete fixture login." });
				const result = await waitForCallbackOrManualInput(interaction, server, {
					message: promptMessage,
					placeholder: redirect,
				});
				if (result.type === "callback") return result.value;
				const code = URL.canParse(result.input) ? new URL(result.input).searchParams.get("code") : result.input;
				return credential(code ?? "");
			} finally {
				server.close();
				attemptsClosed++;
			}
		});
	const { provider } = fauxProvider({ provider: "fixture-oauth" });
	return {
		provider: {
			...provider,
			name: "Fixture OAuth",
			auth: {
				oauth: {
					name: "Fixture OAuth",
					login,
					refresh: async (stored: OAuthCredential) => stored,
					toAuth: async (stored: OAuthCredential) => ({ apiKey: stored.access }),
				},
			},
		},
		get redirect() {
			return redirect;
		},
		get attemptsClosed() {
			return attemptsClosed;
		},
		get callbackUrl() {
			return `${redirect}?code=fixture-code&state=fixture-state`;
		},
	};
}

export function deviceFixture() {
	const complete = Promise.withResolvers<OAuthCredential>();
	const oauth = oauthFixture(async (interaction) => {
		interaction.notify({ type: "device_code", verificationUri: deviceUrl, userCode: deviceCode });
		interaction.notify({ type: "info", message: "Use your test account." });
		interaction.notify({ type: "progress", message: "Waiting for sign-in." });
		return complete.promise;
	});
	return { provider: oauth.provider, finish: () => complete.resolve(credential("fixture-code")) };
}
