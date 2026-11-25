// Runs the provider layer's own callback server once and prints the page a browser would receive.
// Argument "own" registers notagent-lite's page first, as the program's entry does; "provider" does not.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { useOwnSignInPage } from "../../src/branding/index.ts";

if (process.argv[2] === "own") useOwnSignInPage();

const providerRoot = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")));
const { startOAuthCallbackServer } = await import(
	pathToFileURL(join(providerRoot, "auth", "oauth", "callback-server.js")).href
);
const callback = await startOAuthCallbackServer({
	providerName: "Fixture",
	host: "127.0.0.1",
	port: 0,
	path: "/callback",
	complete: async (code: string) => code,
});
const response = await fetch(`${callback.redirectUri}?code=fixture`);
process.stdout.write(await response.text());
await callback.wait();
callback.close();
