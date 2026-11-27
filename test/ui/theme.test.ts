import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { colorToHex } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { DARK_THEME, LIGHT_THEME } from "../../src/config/theme/builtin.ts";
import {
	createBuiltinTheme,
	createTheme,
	loadThemeFile,
	parseThemeJson,
	validateThemeJson,
} from "../../src/config/theme/load.ts";
import { isUiToken } from "../../src/config/theme/tokens.ts";
import { getEditorTheme, getMarkdownTheme, getSelectListTheme } from "../../src/ui/theme/component-themes.ts";
import { detectColorFgBgTheme, detectTerminalTheme, resolveThemeSetting } from "../../src/ui/theme/detect.ts";
import { getLanguageFromPath, highlightCode } from "../../src/ui/theme/highlight.ts";
import { darkTheme } from "./helpers.ts";

const SPEC_VALUES: Record<"dark" | "light", Record<string, string>> = {
	dark: {
		accent: "#b2b9f9",
		borderMuted: "#505050",
		success: "#46a75b",
		error: "#e66073",
		warning: "#f6e2b7",
		muted: "#808080",
		dim: "#666666",
		text: "#d4d4d4",
		thinkingText: "#808080",
		badgeText: "#d4d4d4",
		userMessageBg: "#343541",
		toolOutput: "#808080",
		mdHeading: "#d4d4d4",
		mdLink: "#81a2be",
		mdCodeBlock: "#b5bd68",
		toolDiffAdded: "#0fbc7a",
		toolDiffRemoved: "#cd3131",
		toolDiffAddedBg: "#223a2b",
		toolDiffRemovedBg: "#4a221d",
		toolDiffContext: "#808080",
		syntaxKeyword: "#569cd6",
		thinkingMax: "#ff5fff",
		bashMode: "#b5bd68",
		modeYolo: "#e06c75",
	},
	light: {
		accent: "#22d3ee",
		borderMuted: "#b0b0b0",
		success: "#286e33",
		error: "#9a2739",
		warning: "#9a7326",
		muted: "#6c6c6c",
		dim: "#767676",
		text: "#1f2328",
		badgeText: "#f0f0f1",
		userMessageBg: "#e8e8e8",
		mdHeading: "#9a7326",
		mdListBullet: "#588458",
		toolDiffAdded: "#22863a",
		toolDiffRemoved: "#d73a49",
		toolDiffAddedBg: "#dafbe1",
		toolDiffRemovedBg: "#ffebe9",
		syntaxKeyword: "#0000ff",
		thinkingMax: "#af005f",
	},
};

describe("built-in themes", () => {
	for (const name of ["dark", "light"] as const) {
		it(`resolves the ${name} theme to the specification's values`, () => {
			const theme = createBuiltinTheme(name, "truecolor");
			for (const [key, hex] of Object.entries(SPEC_VALUES[name])) {
				if (!isUiToken(key)) throw new Error(`not a token: ${key}`);
				expect(colorToHex(theme.colors[key]), key).toBe(hex);
			}
			expect(theme.appearance).toBe(name);
		});
	}

	it("passes its own validation", () => {
		expect(() => validateThemeJson("dark", DARK_THEME)).not.toThrow();
		expect(() => validateThemeJson("light", LIGHT_THEME)).not.toThrow();
	});
});

describe("Theme output", () => {
	it("emits truecolour foreground and background sequences and closes without re-opening", () => {
		const theme = darkTheme();
		expect(theme.fg("accent", "x")).toBe("\x1b[38;2;178;185;249mx\x1b[39m");
		expect(theme.bg("userMessageBg", "x")).toBe("\x1b[48;2;52;53;65mx\x1b[49m");
		expect(theme.fg("muted", `a${theme.fg("error", "b")}c`)).toBe(
			"\x1b[38;2;128;128;128ma\x1b[38;2;230;96;115mb\x1b[39mc\x1b[39m",
		);
	});

	it("maps colours to the nearest xterm-256 colour without truecolour", () => {
		const theme = createBuiltinTheme("dark", "256color");
		expect(theme.getFgAnsi("borderMuted")).toBe("\x1b[38;5;239m");
		expect(theme.getRgb("text")).toBeUndefined();
	});

	it("re-opens attributes after nested closes and wraps every line separately, like chalk", () => {
		const theme = darkTheme();
		expect(theme.bold(`a${theme.bold("b")}c`)).toBe("\x1b[1ma\x1b[1mb\x1b[22m\x1b[1mc\x1b[22m");
		expect(theme.italic("a\nb")).toBe("\x1b[3ma\x1b[23m\n\x1b[3mb\x1b[23m");
		expect(theme.underline("")).toBe("");
	});

	it("uses the terminal default sequence for tokens set to the empty string", () => {
		const theme = createTheme({ ...DARK_THEME, colors: { ...DARK_THEME.colors, text: "" } }, "truecolor");
		expect(theme.fg("text", "x")).toBe("\x1b[39mx\x1b[39m");
		expect(colorToHex(theme.colors.text)).toBe("#e5e5e7");
	});

	it("styles text with tokens, raw colours and attributes", () => {
		const theme = darkTheme();
		expect(theme.style("x", { fg: "accent", bold: true })).toBe("\x1b[38;2;178;185;249m\x1b[1mx\x1b[22m\x1b[39m");
		expect(theme.style("x", { bg: "toolDiffAddedBg" })).toBe("\x1b[48;2;34;58;43mx\x1b[49m");
	});

	it("exposes the RGB value of a truecolour token for blending", () => {
		expect(darkTheme().getRgb("text")).toEqual({ r: 212, g: 212, b: 212 });
	});

	it("colours thinking-level borders and the bash-mode border", () => {
		const theme = darkTheme();
		expect(theme.getThinkingBorderColor("high")("─")).toBe(theme.fg("thinkingHigh", "─"));
		expect(theme.getBashModeBorderColor()("─")).toBe(theme.fg("bashMode", "─"));
	});
});

describe("theme files", () => {
	const minimal = () => {
		const colors: Record<string, string | number> = { ...DARK_THEME.colors };
		for (const key of ["toolDiffAddedBg", "toolDiffRemovedBg", "badgeText", "modePlan", "thinkingMax"])
			delete colors[key];
		return { name: "mine", vars: DARK_THEME.vars, colors };
	};

	it("fills optional tokens from their fallbacks, so pi themes load unchanged", () => {
		const theme = createTheme(validateThemeJson("mine", minimal()), "truecolor");
		expect(colorToHex(theme.colors.toolDiffAddedBg)).toBe("#283228");
		expect(colorToHex(theme.colors.toolDiffRemovedBg)).toBe("#3c2828");
		expect(colorToHex(theme.colors.thinkingMax)).toBe("#d183e8");
		expect(colorToHex(theme.colors.modePlan)).toBe("#46a75b");
	});

	it("accepts palette indices and OKLCH values", () => {
		const json = minimal();
		json.colors.accent = 45;
		json.colors.muted = "oklch(0.6 0 0)";
		const theme = createTheme(validateThemeJson("mine", json), "truecolor");
		expect(theme.getFgAnsi("accent")).toBe("\x1b[38;5;45m");
	});

	it("names every missing token, unknown key, bad value, missing variable and cycle", () => {
		const json = minimal();
		delete json.colors.accent;
		json.colors.bogus = "#000000";
		json.colors.muted = "nope";
		json.colors.dim = "#12";
		const vars = { ...json.vars, loopA: "loopB", loopB: "loopA" };
		json.colors.border = "loopA";
		let message = "";
		try {
			validateThemeJson("mine.json", { ...json, colors: { ...json.colors, text: true }, vars, extra: 1 });
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toContain('Invalid theme "mine.json":');
		expect(message).toContain("extra: unknown property");
		expect(message).toContain("colors.accent: required token is missing");
		expect(message).toContain("colors.bogus: unknown key");
		expect(message).toContain("colors.text: must be a string");
	});

	it("reports unresolvable references and malformed colours after the shape is valid", () => {
		const json = minimal();
		json.colors.muted = "nope";
		json.colors.dim = "#12";
		json.colors.border = "loopA";
		const vars = { ...json.vars, loopA: "loopB", loopB: "loopA" };
		expect(() => validateThemeJson("mine", { ...json, vars })).toThrow(
			/colors\.border: circular variable reference: loopA -> loopB -> loopA[\s\S]*colors\.muted: variable "nope" is not defined[\s\S]*colors\.dim: Invalid color value: #12/,
		);
	});

	it("rejects names containing a slash", () => {
		expect(() => validateThemeJson("x", { ...minimal(), name: "a/b" })).toThrow(/must not contain "\/"/);
	});

	it("reports invalid JSON with the file label", () => {
		expect(() => parseThemeJson("broken.json", "{")).toThrow(/Invalid theme "broken.json": not valid JSON/);
	});

	it("loads a theme file asynchronously and records its path", async () => {
		const dir = await mkdtemp(join(tmpdir(), "nal-theme-"));
		const path = join(dir, "mine.json");
		await writeFile(path, `\uFEFF${JSON.stringify(minimal())}`);
		const theme = await loadThemeFile(path, "truecolor");
		expect(theme.name).toBe("mine");
		expect(theme.sourcePath).toBe(path);
	});
});

describe("appearance detection", () => {
	it("classifies COLORFGBG by palette index", () => {
		expect(detectColorFgBgTheme("15;0")).toBe("dark");
		expect(detectColorFgBgTheme("0;15")).toBe("light");
		expect(detectColorFgBgTheme("0;default;8")).toBe("dark");
		expect(detectColorFgBgTheme("default")).toBeUndefined();
		expect(detectColorFgBgTheme(undefined)).toBeUndefined();
	});

	it("prefers the reported background, then the scheme report, then COLORFGBG, then dark", () => {
		expect(detectTerminalTheme({ background: { r: 250, g: 250, b: 250 } }, "dark", "15;0")).toBe("light");
		expect(detectTerminalTheme({}, "light", "15;0")).toBe("light");
		expect(detectTerminalTheme({}, undefined, "0;15")).toBe("light");
		expect(detectTerminalTheme({}, undefined, undefined)).toBe("dark");
	});

	it("resolves light/dark pairs and the default setting", () => {
		expect(resolveThemeSetting("solar/night", "light")).toBe("solar");
		expect(resolveThemeSetting("solar/night", "dark")).toBe("night");
		expect(resolveThemeSetting(undefined, "light")).toBe("light");
		expect(resolveThemeSetting("mine", "dark")).toBe("mine");
		expect(() => resolveThemeSetting("/night", "dark")).toThrow(/expected/);
	});
});

describe("component themes and highlighting", () => {
	it("binds markdown, select-list and editor colours to theme keys", () => {
		const theme = darkTheme();
		expect(getMarkdownTheme(theme).heading("h")).toBe(theme.fg("mdHeading", "h"));
		expect(getSelectListTheme(theme).description("d")).toBe(theme.fg("muted", "d"));
		expect(getEditorTheme(theme).borderColor("─")).toBe(theme.fg("borderMuted", "─"));
	});

	it("highlights supported languages by scope and leaves unscoped text uncoloured", () => {
		const theme = darkTheme();
		const [line] = highlightCode(theme, "const a = 1;", "typescript");
		expect(line).toBe(`${theme.fg("syntaxKeyword", "const")} a = ${theme.fg("syntaxNumber", "1")};`);
	});

	it("decodes escaped characters and keeps multi-line scopes per line", () => {
		const theme = darkTheme();
		expect(highlightCode(theme, "/* <a> &\nb */", "javascript")).toEqual([
			theme.fg("syntaxComment", "/* <a> &"),
			theme.fg("syntaxComment", "b */"),
		]);
	});

	it("draws code without a supported language in mdCodeBlock", () => {
		const theme = darkTheme();
		expect(highlightCode(theme, "a\nb")).toEqual([theme.fg("mdCodeBlock", "a"), theme.fg("mdCodeBlock", "b")]);
		expect(highlightCode(theme, "x", "graphql")).toEqual([theme.fg("mdCodeBlock", "x")]);
	});

	it("maps file extensions to languages", () => {
		expect(getLanguageFromPath("src/main.rs")).toBe("rust");
		expect(getLanguageFromPath("C:\\code\\app.TSX")).toBe("typescript");
		expect(getLanguageFromPath("/x/Dockerfile")).toBe("dockerfile");
		expect(getLanguageFromPath("notes")).toBeUndefined();
	});
});

it("Adapts a structural extension theme to chat tokens", async () => {
	const { liveTheme } = await import("../../src/ui/index.ts");
	const { adaptTheme } = await import("../../src/ui/index.ts");
	const adapted = adaptTheme(liveTheme);
	expect(adapted.name).toBe(liveTheme.name);
	expect(adapted.colors.text).toEqual(liveTheme.colors.text);
	expect(adapted.getRgb("scrollbarThumb")).toBeDefined();
});
