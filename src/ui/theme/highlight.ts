import hljs from "highlight.js/lib/core.js";
import bash from "highlight.js/lib/languages/bash.js";
import c from "highlight.js/lib/languages/c.js";
import clojure from "highlight.js/lib/languages/clojure.js";
import cmake from "highlight.js/lib/languages/cmake.js";
import cpp from "highlight.js/lib/languages/cpp.js";
import csharp from "highlight.js/lib/languages/csharp.js";
import css from "highlight.js/lib/languages/css.js";
import dart from "highlight.js/lib/languages/dart.js";
import dockerfile from "highlight.js/lib/languages/dockerfile.js";
import elixir from "highlight.js/lib/languages/elixir.js";
import erlang from "highlight.js/lib/languages/erlang.js";
import go from "highlight.js/lib/languages/go.js";
import groovy from "highlight.js/lib/languages/groovy.js";
import haskell from "highlight.js/lib/languages/haskell.js";
import ini from "highlight.js/lib/languages/ini.js";
import java from "highlight.js/lib/languages/java.js";
import javascript from "highlight.js/lib/languages/javascript.js";
import json from "highlight.js/lib/languages/json.js";
import kotlin from "highlight.js/lib/languages/kotlin.js";
import less from "highlight.js/lib/languages/less.js";
import lua from "highlight.js/lib/languages/lua.js";
import makefile from "highlight.js/lib/languages/makefile.js";
import markdown from "highlight.js/lib/languages/markdown.js";
import nix from "highlight.js/lib/languages/nix.js";
import ocaml from "highlight.js/lib/languages/ocaml.js";
import perl from "highlight.js/lib/languages/perl.js";
import php from "highlight.js/lib/languages/php.js";
import powershell from "highlight.js/lib/languages/powershell.js";
import protobuf from "highlight.js/lib/languages/protobuf.js";
import python from "highlight.js/lib/languages/python.js";
import r from "highlight.js/lib/languages/r.js";
import ruby from "highlight.js/lib/languages/ruby.js";
import rust from "highlight.js/lib/languages/rust.js";
import scala from "highlight.js/lib/languages/scala.js";
import scss from "highlight.js/lib/languages/scss.js";
import sql from "highlight.js/lib/languages/sql.js";
import swift from "highlight.js/lib/languages/swift.js";
import typescript from "highlight.js/lib/languages/typescript.js";
import vim from "highlight.js/lib/languages/vim.js";
import xml from "highlight.js/lib/languages/xml.js";
import yaml from "highlight.js/lib/languages/yaml.js";
import type { Theme, UiColor } from "../../config/index.ts";

// Only the grammars the extension map below can name are registered: loading all of highlight.js costs
// about three times as much startup time.
const LANGUAGES = {
	bash,
	c,
	clojure,
	cmake,
	cpp,
	csharp,
	css,
	dart,
	dockerfile,
	elixir,
	erlang,
	go,
	groovy,
	haskell,
	ini,
	java,
	javascript,
	json,
	kotlin,
	less,
	lua,
	makefile,
	markdown,
	nix,
	ocaml,
	perl,
	php,
	powershell,
	protobuf,
	python,
	r,
	ruby,
	rust,
	scala,
	scss,
	sql,
	swift,
	typescript,
	vim,
	xml,
	yaml,
};

for (const [name, language] of Object.entries(LANGUAGES)) {
	hljs.registerLanguage(name, language);
}

type ScopeStyle = { kind: "color"; color: UiColor } | { kind: "attribute"; attribute: "italic" | "bold" | "underline" };

/** highlight.js scope → theme key (specification 9.3). Text outside these scopes keeps the surrounding colour. */
const SCOPE_STYLES: Readonly<Record<string, ScopeStyle>> = {
	keyword: { kind: "color", color: "syntaxKeyword" },
	built_in: { kind: "color", color: "syntaxType" },
	literal: { kind: "color", color: "syntaxNumber" },
	number: { kind: "color", color: "syntaxNumber" },
	regexp: { kind: "color", color: "syntaxString" },
	string: { kind: "color", color: "syntaxString" },
	comment: { kind: "color", color: "syntaxComment" },
	doctag: { kind: "color", color: "syntaxComment" },
	meta: { kind: "color", color: "muted" },
	function: { kind: "color", color: "syntaxFunction" },
	title: { kind: "color", color: "syntaxFunction" },
	class: { kind: "color", color: "syntaxType" },
	type: { kind: "color", color: "syntaxType" },
	tag: { kind: "color", color: "syntaxPunctuation" },
	name: { kind: "color", color: "syntaxKeyword" },
	attr: { kind: "color", color: "syntaxVariable" },
	variable: { kind: "color", color: "syntaxVariable" },
	params: { kind: "color", color: "syntaxVariable" },
	operator: { kind: "color", color: "syntaxOperator" },
	punctuation: { kind: "color", color: "syntaxPunctuation" },
	emphasis: { kind: "attribute", attribute: "italic" },
	strong: { kind: "attribute", attribute: "bold" },
	link: { kind: "attribute", attribute: "underline" },
	addition: { kind: "color", color: "toolDiffAdded" },
	deletion: { kind: "color", color: "toolDiffRemoved" },
};

/** Whether a fence language or language id has a registered grammar. */
export function supportsLanguage(language: string): boolean {
	return hljs.getLanguage(language) !== undefined;
}

/**
 * Highlights code and returns one styled string per line. Without a supported language every line is
 * `mdCodeBlock` (no auto-detection: it misreads prose as code).
 */
export function highlightCode(theme: Theme, code: string, language?: string): string[] {
	if (language === undefined || !supportsLanguage(language)) {
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	}
	const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
	return renderHighlightedHtml(theme, html).split("\n");
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#x27;": "'",
};

/** Converts highlight.js output (`<span class="hljs-…">` and the five escaped characters) to styled text. */
function renderHighlightedHtml(theme: Theme, html: string): string {
	const scopes: (string | undefined)[] = [];
	let output = "";
	for (const [token, classes] of html.matchAll(/<span class="([^"]*)">|<\/span>|[^<]+/g)) {
		if (classes !== undefined) scopes.push(scopeOf(classes));
		else if (token === "</span>") scopes.pop();
		else output += styleText(theme, decodeEntities(token), scopes);
	}
	return output;
}

function decodeEntities(text: string): string {
	return text.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => HTML_ENTITIES[entity] ?? entity);
}

function scopeOf(classes: string): string | undefined {
	return classes
		.split(/\s+/)
		.find((name) => name.startsWith("hljs-"))
		?.slice("hljs-".length);
}

function styleText(theme: Theme, text: string, scopes: readonly (string | undefined)[]): string {
	const style = activeStyle(scopes);
	if (style === undefined) return text;
	const apply = (line: string) => {
		if (line === "") return line;
		if (style.kind === "color") return theme.fg(style.color, line);
		return theme[style.attribute](line);
	};
	return text.split("\n").map(apply).join("\n");
}

/** The style of the innermost scope that has one; `meta-keyword` and `title.class` fall back to their prefix. */
function activeStyle(scopes: readonly (string | undefined)[]): ScopeStyle | undefined {
	for (let index = scopes.length - 1; index >= 0; index--) {
		const scope = scopes[index];
		if (scope === undefined) continue;
		const style = SCOPE_STYLES[scope] ?? SCOPE_STYLES[scope.split(/[.-]/)[0] ?? ""];
		if (style !== undefined) return style;
	}
	return undefined;
}

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
	ts: "typescript",
	tsx: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	go: "go",
	java: "java",
	kt: "kotlin",
	swift: "swift",
	dart: "dart",
	groovy: "groovy",
	gradle: "groovy",
	nix: "nix",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	cs: "csharp",
	php: "php",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "fish",
	ps1: "powershell",
	sql: "sql",
	html: "html",
	htm: "html",
	css: "css",
	scss: "scss",
	sass: "sass",
	less: "less",
	json: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "toml",
	xml: "xml",
	md: "markdown",
	markdown: "markdown",
	dockerfile: "dockerfile",
	makefile: "makefile",
	cmake: "cmake",
	lua: "lua",
	perl: "perl",
	r: "r",
	scala: "scala",
	clj: "clojure",
	ex: "elixir",
	exs: "elixir",
	erl: "erlang",
	hs: "haskell",
	ml: "ocaml",
	vim: "vim",
	graphql: "graphql",
	proto: "protobuf",
	tf: "hcl",
	hcl: "hcl",
};

/**
 * The highlighter language for a file path, by extension (or the whole name for `Dockerfile` and `Makefile`).
 * Languages without a registered grammar (fish, sass, graphql, hcl) are still named; {@link highlightCode}
 * draws them unhighlighted.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
	const name = filePath.split(/[\\/]/).pop() ?? "";
	const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	// A file can be named like a member that every object has, such as "constructor".
	return Object.hasOwn(EXTENSION_LANGUAGES, extension) ? EXTENSION_LANGUAGES[extension] : undefined;
}
