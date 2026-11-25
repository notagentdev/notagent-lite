export function inheritedMcpEnvironment(env: NodeJS.ProcessEnv, credentialNames: readonly string[]): NodeJS.ProcessEnv {
	const blocked = new Set(credentialNames.map((name) => name.toUpperCase()));
	return Object.fromEntries(Object.entries(env).filter(([key]) => !blocked.has(key.toUpperCase())));
}
