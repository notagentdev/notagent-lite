import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { clinePassModels } from "./cline-pass.models.ts";

export const CLINE_API_KEY = "CLINE_API_KEY";
const keyLabel = "Cline API key";

export function clinePassProvider() {
	return createProvider({
		id: "cline-pass",
		name: "ClinePass",
		baseUrl: "https://api.cline.bot/api/v1",
		auth: {
			apiKey: {
				name: keyLabel,
				async login(interaction) {
					interaction.signal.throwIfAborted();
					const key = await interaction.prompt({ type: "secret", message: `Enter ${keyLabel}` });
					interaction.signal.throwIfAborted();
					return { type: "api_key", key };
				},
				async resolve({ ctx, credential, signal }) {
					signal.throwIfAborted();
					if (credential?.key)
						return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
					const key = await ctx.env(CLINE_API_KEY);
					signal.throwIfAborted();
					return key ? { auth: { apiKey: key }, source: CLINE_API_KEY } : undefined;
				},
			},
		},
		models: clinePassModels,
		api: openAICompletionsApi(),
	});
}
