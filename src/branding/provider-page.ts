import { registerHooks } from "node:module";

/**
 * The provider layer renders the page a browser shows after a sign-in itself and offers no option to
 * supply it. Its page module is resolved to ours, so that page carries notagent's mark. Call this before
 * anything loads the provider layer.
 */
export function useOwnSignInPage(): void {
	const providerPage = new URL("./utils/oauth-page.js", import.meta.resolve("@earendil-works/pi-ai")).href;
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
	const ownPage = new URL(`./sign-in-page.${extension}`, import.meta.url).href;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const resolved = nextResolve(specifier, context);
			// Our page is resolved like any module of ours, so its own format applies, not the replaced module's.
			return resolved.url === providerPage ? nextResolve(ownPage, context) : resolved;
		},
	});
}
