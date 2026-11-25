// highlight.js 10 ships its typings only for the package root, and those reference the DOM library, which would
// leak browser globals into the whole program. These declarations cover the part of the core API the
// highlighter uses.

declare module "highlight.js/lib/core.js" {
	interface HighlightLanguage {
		readonly name?: string;
	}

	interface HighlightApi {
		registerLanguage(name: string, language: (api: HighlightApi) => HighlightLanguage): void;
		getLanguage(name: string): HighlightLanguage | undefined;
		highlight(code: string, options: { language: string; ignoreIllegals: boolean }): { value: string };
	}

	const hljs: HighlightApi;
	export default hljs;
}

declare module "highlight.js/lib/languages/*" {
	import type hljs from "highlight.js/lib/core.js";

	const language: (api: typeof hljs) => { readonly name?: string };
	export default language;
}
