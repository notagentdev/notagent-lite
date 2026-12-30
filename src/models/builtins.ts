import type { Provider } from "@earendil-works/pi-ai";
import { radiusProvider } from "@earendil-works/pi-ai/providers/all";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { antLingProvider } from "@earendil-works/pi-ai/providers/ant-ling";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { azureProvider } from "@earendil-works/pi-ai/providers/azure";
import { basetenProvider } from "@earendil-works/pi-ai/providers/baseten";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { googleAiUltraProvider } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { huggingfaceProvider } from "@earendil-works/pi-ai/providers/huggingface";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { nvidiaProvider } from "@earendil-works/pi-ai/providers/nvidia";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { qwenTokenPlanProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan";
import { qwenTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-cn";
import { qwenTokenPlanIndividualProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual";
import { qwenTokenPlanIndividualCnProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual-cn";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { xiaomiTokenPlanAmsProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-ams";
import { xiaomiTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-cn";
import { xiaomiTokenPlanSgpProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-sgp";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { zaiCodingCnProvider } from "@earendil-works/pi-ai/providers/zai-coding-cn";
import { withCatalogChanges } from "./catalog.ts";
import { CLINE_API_KEY, clinePassProvider } from "./cline-pass.ts";
import { customOpenAIProvider, lmStudioProvider, ollamaProvider } from "./openai-compatible.ts";

// Keep factories lazy, including those pi-ai calls eagerly in builtinProviders().
const catalogFactories: Readonly<Record<string, () => Provider>> = {
	"amazon-bedrock": amazonBedrockProvider,
	"ant-ling": antLingProvider,
	anthropic: anthropicProvider,
	azure: azureProvider,
	baseten: basetenProvider,
	cerebras: cerebrasProvider,
	"cline-pass": clinePassProvider,
	"cloudflare-ai-gateway": cloudflareAIGatewayProvider,
	"cloudflare-workers-ai": cloudflareWorkersAIProvider,
	custom: customOpenAIProvider,
	deepseek: deepseekProvider,
	fireworks: fireworksProvider,
	"github-copilot": githubCopilotProvider,
	google: googleProvider,
	"google-ai-ultra": () => {
		const clientId = process.env.NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
		const clientSecret = process.env.NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
		const provider = googleAiUltraProvider({ clientId: clientId ?? "", clientSecret: clientSecret ?? "" });
		if (clientId && clientSecret) return provider;
		const missing = async (): Promise<never> => {
			throw new Error(
				"Google AI Ultra requires this app’s Google Desktop OAuth client. Set NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_ID and NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_SECRET.",
			);
		};
		const oauth = provider.auth.oauth;
		return oauth
			? {
					...provider,
					auth: { ...provider.auth, oauth: { ...oauth, login: missing, refresh: missing, toAuth: missing } },
				}
			: provider;
	},
	"google-vertex": googleVertexProvider,
	groq: groqProvider,
	huggingface: huggingfaceProvider,
	"kimi-coding": kimiCodingProvider,
	lmstudio: lmStudioProvider,
	meta: metaProvider,
	minimax: minimaxProvider,
	"minimax-cn": minimaxCnProvider,
	mistral: mistralProvider,
	moonshotai: moonshotaiProvider,
	"moonshotai-cn": moonshotaiCnProvider,
	nvidia: nvidiaProvider,
	ollama: ollamaProvider,
	openai: openaiProvider,
	"openai-codex": openaiCodexProvider,
	opencode: opencodeProvider,
	"opencode-go": opencodeGoProvider,
	openrouter: openrouterProvider,
	"qwen-token-plan": qwenTokenPlanProvider,
	"qwen-token-plan-cn": qwenTokenPlanCnProvider,
	"qwen-token-plan-individual": qwenTokenPlanIndividualProvider,
	"qwen-token-plan-individual-cn": qwenTokenPlanIndividualCnProvider,
	radius: () => radiusProvider({ gateway: process.env.PI_RADIUS_GATEWAY?.trim() || undefined }),
	together: togetherProvider,
	typesafe: typesafeProvider,
	"vercel-ai-gateway": vercelAIGatewayProvider,
	xai: xaiProvider,
	xiaomi: xiaomiProvider,
	"xiaomi-token-plan-ams": xiaomiTokenPlanAmsProvider,
	"xiaomi-token-plan-cn": xiaomiTokenPlanCnProvider,
	"xiaomi-token-plan-sgp": xiaomiTokenPlanSgpProvider,
	zai: zaiProvider,
	"zai-coding-cn": zaiCodingCnProvider,
};

export const builtinProviderFactories: Readonly<Record<string, () => Provider>> = Object.fromEntries(
	Object.entries(catalogFactories).map(([id, factory]) => [id, () => withCatalogChanges(factory())]),
);

// Providers own auth checks. These names preselect providers worth checking at startup without
// building the entire catalog. Explicit checks still query the live auth context.
export async function hasAmbientCredential(
	provider: string,
	env: (name: string) => Promise<string | undefined>,
): Promise<boolean> {
	for (const name of credentialNames(provider)) if (await env(name)) return true;
	return false;
}

export function credentialNames(provider: string): string[] {
	const prefix = provider.toUpperCase().replaceAll("-", "_");
	return [
		`${prefix}_API_KEY`,
		`${prefix}_TOKEN`,
		...(Object.hasOwn(authAliases, provider) ? (authAliases[provider] ?? []) : []),
	];
}

const qwen = ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"];
const qwenCn = [
	"QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
	"QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
	"QWEN_TOKEN_PLAN_CN_API_KEY",
];

const authAliases: Readonly<Record<string, string[]>> = {
	"amazon-bedrock": ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"],
	anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE"],
	azure: ["AZURE_OPENAI_API_KEY"],
	"cline-pass": [CLINE_API_KEY],
	"cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
	"cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
	"github-copilot": ["COPILOT_GITHUB_TOKEN"],
	google: ["GEMINI_API_KEY"],
	"google-vertex": ["GOOGLE_CLOUD_API_KEY", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"],
	huggingface: ["HF_TOKEN"],
	"kimi-coding": ["KIMI_API_KEY"],
	"moonshotai-cn": ["MOONSHOT_API_KEY"],
	"opencode-go": ["OPENCODE_API_KEY"],
	"qwen-token-plan": qwen,
	"qwen-token-plan-individual": qwen,
	"qwen-token-plan-cn": qwenCn,
	"qwen-token-plan-individual-cn": qwenCn,
	"vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
};

// These credential sources are consumed by the streaming implementation or its SDK,
// including values that the provider's auth check only reads conditionally.
const streamCredentialNames = [
	"NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_SECRET",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"GOOGLE_APPLICATION_CREDENTIALS",
];

export async function providerAuthEnvironment(providers: readonly Provider[], signal: AbortSignal): Promise<string[]> {
	const names = new Set(streamCredentialNames);
	const present = new Set(
		Object.keys(process.env)
			.filter((name) => process.env[name])
			.map((name) => name.toUpperCase()),
	);
	await Promise.all(
		providers.map(async ({ auth }) => {
			const apiKey = auth.apiKey;
			if (!apiKey) return;
			const excluded = new Set<string>();
			for (;;) {
				signal.throwIfAborted();
				const available = new Set<string>();
				const ctx = {
					env: async (name: string) => {
						const key = name.toUpperCase();
						names.add(key);
						if (excluded.has(key) || !present.has(key)) return undefined;
						available.add(key);
						return "credential-environment-probe";
					},
					fileExists: async () => false,
				};
				await (apiKey.check ?? apiKey.resolve)({ ctx, signal });
				if (available.size === 0) return;
				for (const key of available) excluded.add(key);
			}
		}),
	);
	return [...names];
}
