import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

/**
 * Built-in providers own environment resolution. Probe their lookups without
 * passing secret values, opening credential files or making model requests.
 */
export async function inheritedMcpEnvironment(
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
	additionalCredentialNames: readonly string[] = [],
): Promise<NodeJS.ProcessEnv> {
	const blocked = new Set(additionalCredentialNames.map((name) => name.toUpperCase()));
	await Promise.all(
		builtinProviders().map(async ({ auth }) => {
			const apiKey = auth.apiKey;
			if (!apiKey) return;
			const seen = new Set<string>();
			// Explore fallback branches after a provider has found an alternative.
			for (;;) {
				const consulted = new Set<string>();
				const ctx = {
					env: async (name: string) => {
						consulted.add(name);
						return seen.has(name) || !env[name] ? undefined : "mcp-environment-probe";
					},
					fileExists: async () => false,
				};
				await (apiKey.check ?? apiKey.resolve)({ ctx, signal });
				for (const name of consulted) blocked.add(name.toUpperCase());
				const found = [...consulted].filter((name) => !seen.has(name));
				if (!found.length) return;
				for (const name of found) seen.add(name);
			}
		}),
	);
	return Object.fromEntries(Object.entries(env).filter(([key]) => !blocked.has(key.toUpperCase())));
}
