import { readFile } from "node:fs/promises";
import { type Color, colorToHex, parseColor, type TerminalColorMode } from "@notagent-lite/tui";
import type { ThemeColorValue, ThemeContract } from "../../ui/index.ts";
import { DARK_THEME, LIGHT_THEME } from "./builtin.ts";
import { type ResolvedColorValue, Theme, type ThemeOptions } from "./theme.ts";
import { isUiToken, THEME_TOKENS, TOKEN_NAMES, tokenRecord, type UiThemeJson, type UiToken } from "./tokens.ts";

export type BuiltinThemeName = "dark" | "light";

const BUILTIN_THEMES: Readonly<Record<BuiltinThemeName, UiThemeJson>> = { dark: DARK_THEME, light: LIGHT_THEME };

const TOP_LEVEL_KEYS = new Set(["$schema", "name", "appearance", "vars", "colors", "export"]);
const EXPORT_KEYS = new Set(["pageBg", "cardBg", "infoBg"]);

/** One of the built-in themes. */
export function createBuiltinTheme(name: BuiltinThemeName, mode: TerminalColorMode, options: ThemeOptions = {}): Theme {
	return createTheme(BUILTIN_THEMES[name], mode, options);
}

/** Adapt a compatible extension theme to the additional tokens used by chat. */
export function adaptTheme(theme: ThemeContract): Theme {
	if (theme instanceof Theme) return theme;
	const mode = theme.getColorMode();
	const fallback = createBuiltinTheme(theme.appearance, mode);
	const colors: Partial<Record<UiToken, Color>> = theme.colors;
	return new Theme(
		tokenRecord((token) => {
			const color = colors[token] ?? fallback.colors[token];
			return color.kind === "indexed" ? color.index : colorToHex(color);
		}),
		mode,
		{
			name: theme.name,
			sourcePath: theme.sourcePath,
			sourceInfo: theme.sourceInfo,
			appearance: theme.appearance,
		},
	);
}

/** A theme from a validated document: variables resolved, optional tokens filled from their fallbacks. */
export function createTheme(json: UiThemeJson, mode: TerminalColorMode, options: ThemeOptions = {}): Theme {
	return new Theme(resolveThemeValues(json.name, json), mode, {
		name: json.name,
		appearance: json.appearance,
		...options,
	});
}

/** Reads, parses, validates and builds a theme file. Errors name the file and every offending key. */
export async function loadThemeFile(path: string, mode: TerminalColorMode, options: ThemeOptions = {}): Promise<Theme> {
	const content = await readFile(path, "utf8");
	return createTheme(parseThemeJson(path, content), mode, { sourcePath: path, ...options });
}

/** Parses and validates the text of a theme file. */
export function parseThemeJson(label: string, content: string): UiThemeJson {
	let json: unknown;
	try {
		json = JSON.parse(content.replace(/^﻿/, ""));
	} catch (error) {
		throw new Error(
			`Invalid theme "${label}": not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return validateThemeJson(label, json);
}

/**
 * Checks a theme document against the format of the specification (pi's format plus optional notagent tokens):
 * shape, required tokens, value types, variable references and colour syntax. All problems are reported at once.
 */
export function validateThemeJson(label: string, json: unknown): UiThemeJson {
	const problems: string[] = [];
	if (hasThemeShape(json, problems)) {
		problems.push(...resolutionProblems(json));
		if (problems.length === 0) return json;
	}
	throw new Error(`Invalid theme "${label}":\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
}

/** Collects the shape problems of a document into `problems`; true when there are none. */
function hasThemeShape(json: unknown, problems: string[]): json is UiThemeJson {
	problems.push(...shapeProblems(json));
	return problems.length === 0;
}

function shapeProblems(json: unknown): string[] {
	if (!isRecord(json)) return ["the document must be a JSON object"];
	const problems: string[] = [];
	for (const key of Object.keys(json)) {
		if (!TOP_LEVEL_KEYS.has(key)) problems.push(`${key}: unknown property`);
	}
	if (typeof json.name !== "string" || json.name === "") {
		problems.push("name: required, must be a non-empty string");
	} else if (json.name.includes("/")) {
		problems.push(`name: "${json.name}" must not contain "/", which is reserved for light/dark theme pairs`);
	}
	if (json.appearance !== undefined && json.appearance !== "dark" && json.appearance !== "light") {
		problems.push('appearance: must be "dark" or "light"');
	}
	if (json.vars !== undefined) problems.push(...valueMapProblems("vars", json.vars, () => true));
	if (!isRecord(json.colors)) {
		problems.push("colors: required, must be an object");
	} else {
		problems.push(...valueMapProblems("colors", json.colors, isUiToken));
		for (const token of TOKEN_NAMES) {
			if (THEME_TOKENS[token].fallback === undefined && !(token in json.colors)) {
				problems.push(`colors.${token}: required token is missing`);
			}
		}
	}
	if (json.export !== undefined) {
		problems.push(...valueMapProblems("export", json.export, (key) => EXPORT_KEYS.has(key)));
	}
	return problems;
}

function valueMapProblems(path: string, value: unknown, isKnownKey: (key: string) => boolean): string[] {
	if (!isRecord(value)) return [`${path}: must be an object`];
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(value)) {
		if (!isKnownKey(key)) problems.push(`${path}.${key}: unknown key`);
		else if (!isColorValue(entry)) {
			problems.push(`${path}.${key}: must be a string (#rrggbb, a variable name or "") or an integer 0-255`);
		}
	}
	return problems;
}

function isColorValue(value: unknown): value is ThemeColorValue {
	return typeof value === "string" || (Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 255);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolutionProblems(json: UiThemeJson): string[] {
	const problems: string[] = [];
	const entries: [string, ThemeColorValue | undefined][] = [
		...Object.entries(json.colors).map(([key, value]): [string, ThemeColorValue | undefined] => [
			`colors.${key}`,
			value,
		]),
		...Object.entries(json.export ?? {}).map(([key, value]): [string, ThemeColorValue | undefined] => [
			`export.${key}`,
			value,
		]),
	];
	for (const [path, value] of entries) {
		if (value === undefined) continue;
		try {
			checkColor(resolveVariable(value, json.vars ?? {}, []));
		} catch (error) {
			problems.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return problems;
}

function checkColor(value: ResolvedColorValue): void {
	if (value !== "") parseColor(value);
}

/** Resolves the colour values of a document to literal values, with fallbacks applied. */
function resolveThemeValues(label: string, json: UiThemeJson): Record<UiToken, ResolvedColorValue> {
	const colors: Partial<Record<UiToken, ThemeColorValue>> = json.colors;
	const own: Partial<Record<UiToken, ResolvedColorValue>> = {};
	for (const token of TOKEN_NAMES) {
		const value = colors[token];
		if (value !== undefined) own[token] = resolveVariable(value, json.vars ?? {}, []);
	}
	return tokenRecord((token) => resolveFallback(label, token, own));
}

function resolveFallback(
	label: string,
	token: UiToken,
	resolved: Partial<Record<UiToken, ResolvedColorValue>>,
): ResolvedColorValue {
	let current: UiToken | undefined = token;
	while (current !== undefined) {
		const value = resolved[current];
		if (value !== undefined) return value;
		current = THEME_TOKENS[current].fallback;
	}
	throw new Error(`Invalid theme "${label}": colors.${token} has no value and no fallback`);
}

function isLiteral(value: string): boolean {
	return value === "" || value.startsWith("#") || /^ok(lch|hsl)\(/i.test(value);
}

function resolveVariable(
	value: ThemeColorValue,
	vars: Readonly<Record<string, ThemeColorValue>>,
	chain: string[],
): ResolvedColorValue {
	if (typeof value === "number" || isLiteral(value)) return value;
	if (chain.includes(value)) throw new Error(`circular variable reference: ${[...chain, value].join(" -> ")}`);
	// Only the document's own variables count: `constructor` or `__proto__` are not variables.
	const next = Object.hasOwn(vars, value) ? vars[value] : undefined;
	if (next === undefined) throw new Error(`variable "${value}" is not defined in vars`);
	return resolveVariable(next, vars, [...chain, value]);
}
