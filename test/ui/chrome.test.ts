import {
	Loader,
	renderFakeCursor,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	KeybindingsManager as TuiKeybindingsManager,
	TuiMainScreen,
} from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { createBuiltinTheme } from "../../src/config/theme/load.ts";
import { CustomEditor, scrollBorder } from "../../src/ui/chrome/custom-editor.ts";
import { Footer, type FooterState } from "../../src/ui/chrome/footer.ts";
import { PendingMessages } from "../../src/ui/chrome/pending-messages.ts";
import { StartupHeader } from "../../src/ui/chrome/startup-header.ts";
import { DynamicBorder } from "../../src/ui/shared/dynamic-border.ts";
import { createKeybindingHints, formatKeyText } from "../../src/ui/shared/keybinding-hints.ts";
import { getEditorTheme } from "../../src/ui/theme/component-themes.ts";
import { chatKeysFrom } from "../../src/ui/transcript/context.ts";
import type { KeybindingsManager, StatusIndicator } from "../../src/ui/types.ts";
import { darkTheme, expectExactWidth, expectWithinWidth, frame, TestTerminal, WIDTHS } from "./helpers.ts";

const theme = darkTheme();

describe("startup header", () => {
	const info = {
		appName: "notagent",
		version: "0.1.81",
		cwd: "~/projects/demo",
		gitBranch: "main",
		model: "anthropic/claude-sonnet-4-5",
	};

	it("draws the card of the specification at W = 80", () => {
		const rows = new StartupHeader(theme, info).render(80);
		expect(frame(rows)).toEqual([
			"",
			" ╭────────────────────────────────────╮",
			" │ Welcome to notagent v0.1.81        │",
			" │ Send /help for help information.   │",
			" │                                    │",
			" │ Directory: ~/projects/demo         │",
			" │ Git: main                          │",
			" │ Model: anthropic/claude-sonnet-4-5 │",
			" ╰────────────────────────────────────╯",
			"",
		]);
		expectExactWidth(rows, 80);
		expect(rows[2]).toContain(theme.bold(theme.fg("accent", "notagent")));
		expect(rows[6]).toContain(theme.fg("accent", "main"));
	});

	it("names a missing repository and model, and truncates with … when narrow", () => {
		const rows = frame(new StartupHeader(theme, { ...info, gitBranch: undefined, model: undefined }).render(30));
		expect(rows[1]).toBe(" ╭──────────────────────────╮");
		expect(rows[6]).toBe(" │ Git: not a repository    │");
		expect(rows[7]).toBe(" │ Model: not set, use /mo… │");
	});

	it("shows only the title below eight columns", () => {
		expect(frame(new StartupHeader(theme, info).render(7))).toEqual(["", "Welcome", ""]);
	});

	it("fits every width", () => {
		for (const width of WIDTHS) expectExactWidth(new StartupHeader(theme, info).render(width), width);
	});
});

describe("footer", () => {
	const state: FooterState = {
		usage: { input: 12_000, output: 1400, cacheRead: 45_000, cacheWrite: 3100, cost: 0.042 },
		latestPrompt: { input: 500, cacheRead: 9210, cacheWrite: 290 },
		subscription: false,
		contextPercent: 6.1,
		contextWindow: 200_000,
		model: { id: "claude-sonnet-4-5", provider: "anthropic", reasoning: true },
		thinkingLevel: "medium",
		providerCount: 1,
		backgroundShells: 0,
	};

	it("shows the latest Radius credit pool with the session cost", () => {
		for (const [pool, label] of [
			["plan", "sub"],
			["payg", "payg"],
		] as const) {
			const rows = frame(new Footer(theme, { ...state, subscription: true, creditPool: pool }).render(120));
			expect(rows.join(" ")).toContain(`$0.042 (${label})`);
		}
	});

	it("labels the last request cache rate in the stats row at W = 80", () => {
		const [row] = new Footer(theme, state).render(80);
		expect(frame([row ?? ""])).toEqual([
			"  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k   claude-sonnet-4-5 • medium",
		]);
		expect(row).toContain(theme.getFgAnsi("dim"));
	});

	it("leaves two columns free on the right", () => {
		const [row] = frame(new Footer(theme, state).render(90));
		expect(row?.length).toBe(88);
	});

	it("shows zero context before a response and unknown context after a compaction", () => {
		const fresh: FooterState = {
			...state,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
			latestPrompt: undefined,
			subscription: true,
			contextPercent: undefined,
			model: undefined,
		};
		expect(frame(new Footer(theme, fresh).render(40))[0]).toContain("0.0%/200k");
		expect(frame(new Footer(theme, { ...fresh, contextWindow: 0 }).render(40))[0]).toContain("0.0%/0");
		expect(frame(new Footer(theme, { ...state, contextPercent: undefined }).render(80))[0]).toContain("?/200k");
	});

	it("colours the context figure from 70 % and 90 %", () => {
		expect(new Footer(theme, { ...state, contextPercent: 75 }).render(80)[0]).toContain(
			theme.fg("warning", "75.0%/200k"),
		);
		expect(new Footer(theme, { ...state, contextPercent: 95 }).render(80)[0]).toContain(
			theme.fg("error", "95.0%/200k"),
		);
	});

	it("names thinking off, running shells and the provider when several exist", () => {
		const row = frame(
			new Footer(theme, { ...state, thinkingLevel: "off", backgroundShells: 2, providerCount: 2 }).render(120),
		)[0];
		expect(row?.endsWith("(anthropic) claude-sonnet-4-5 • thinking off • 2 bash")).toBe(true);
	});

	it("truncates the right part without an ellipsis and the left part with one", () => {
		expect(frame(new Footer(theme, state).render(70))[0]).toBe(
			"  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k  claude-sonnet-4-5",
		);
		expect(frame(new Footer(theme, state).render(20))[0]).toBe("  ↑12k ↓1.4k R4...");
	});

	it("keeps the alignment gap when an empty model ID leaves only the gap to draw", () => {
		const model = { id: "", provider: "anthropic", reasoning: false };
		const [row] = new Footer(theme, { ...state, model }).render(53);
		expect(stripTerminalSequences(row ?? "")).toBe("  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k  ");
	});

	it("aligns the title under the model and keeps the shortened location and branch on the left", () => {
		const rows = frame(
			new Footer(theme, {
				...state,
				workspace: { cwd: "/home/dev/demo", homeDir: "/home/dev", branch: "main" },
				sessionName: "fix tests",
			}).render(80),
		);
		expect(rows[1]).toBe(`  ~/demo (main)${" ".repeat(54)}fix tests`);
		expect(rows[1]?.length).toBe(rows[0]?.length);
	});

	it("keeps the whole title and truncates a location that does not fit beside it", () => {
		const cwd = `/srv/${"deep/".repeat(30)}project`;
		const [stats, row] = frame(
			new Footer(theme, { ...state, workspace: { cwd }, sessionName: "fix tests" }).render(80),
		);
		expect(row?.endsWith("...  fix tests")).toBe(true);
		expect(row?.startsWith("  /srv/deep/")).toBe(true);
		expect(row?.length).toBe(stats?.length);
	});

	it("truncates a title that is wider than the row and drops the location", () => {
		const rows = frame(
			new Footer(theme, { ...state, workspace: { cwd: "/srv/project" }, sessionName: "x".repeat(300) }).render(40),
		);
		expect(rows[1]).not.toContain("/srv");
		expect(rows[1]?.trimEnd().endsWith("...")).toBe(true);
		expectWithinWidth(rows, 40);
	});

	it("right-aligns a title without a workspace and omits the row when both sides are empty", () => {
		const model = { id: "model", provider: "anthropic", reasoning: false };
		const [stats, name] = frame(new Footer(theme, { ...state, model, sessionName: "Title" }).render(80));
		expect(name).toBe(`${" ".repeat(73)}Title`);
		expect(name?.length).toBe(stats?.length);
		expect(new Footer(theme, { ...state, workspace: { cwd: "" }, sessionName: "\x1b[31m" }).render(80)).toHaveLength(1);
	});

	it("neutralizes terminal sequences and line breaks in a session title", () => {
		const [, name] = new Footer(theme, { ...state, sessionName: "\x1b]52;c;PAYLOAD\x07First\nsecond" }).render(80);
		expect(name).not.toContain("PAYLOAD");
		expect(name).not.toContain("\x1b]52;");
		expect(name).toContain(theme.fg("success", "First second"));
	});

	it("shows the goal on the location row, under the model and after the session name", () => {
		const rows = frame(
			new Footer(theme, {
				...state,
				workspace: { cwd: "/home/dev/demo", homeDir: "/home/dev", branch: "main" },
				sessionName: "fix tests",
				goal: "Pursuing goal (2m)",
			}).render(80),
		);
		expect(rows).toHaveLength(2);
		expect(rows[1]).toBe(`  ~/demo (main)${" ".repeat(33)}fix tests • Pursuing goal (2m)`);
		expect(rows[1]?.length).toBe(rows[0]?.length);
	});

	it("puts the goal alone under the model when there is no location and no session name", () => {
		const rows = frame(new Footer(theme, { ...state, goal: "Goal paused (/goal resume)" }).render(80));
		expect(rows).toHaveLength(2);
		expect(rows[1]).toBe(`${" ".repeat(52)}Goal paused (/goal resume)`);
		expect(new Footer(theme, state).render(80)).toHaveLength(1);
	});

	it("keeps the whole goal, cuts a long session name beside it and drops a name that has no room", () => {
		const goal = "Goal unmet (63.9K / 50K tokens)";
		const [, wide] = frame(new Footer(theme, { ...state, sessionName: "x".repeat(300), goal }).render(80));
		expect(wide).toBe(`    ${"x".repeat(37)}... • ${goal}`);
		const [, narrow] = frame(new Footer(theme, { ...state, sessionName: "x".repeat(300), goal }).render(40));
		expect(narrow).toBe(`${" ".repeat(7)}${goal}`);
		expectWithinWidth(frame(new Footer(theme, { ...state, sessionName: "name", goal }).render(20)), 20);
	});

	it("draws the goal in the accent colour and neutralizes terminal sequences in it", () => {
		const [, row] = new Footer(theme, { ...state, goal: "\x1b]52;c;PAYLOAD\x07Pursuing goal\n(2m)" }).render(80);
		expect(row).not.toContain("PAYLOAD");
		expect(row).toContain(theme.fg("accent", "Pursuing goal (2m)"));
	});

	it("stays within every width", () => {
		for (const width of WIDTHS)
			expectWithinWidth(new Footer(theme, { ...state, sessionName: "x".repeat(300) }).render(width), width);
	});

	describe.each(["dark", "light"] as const)("in the %s theme", (appearance) => {
		const palette = createBuiltinTheme(appearance, "truecolor");
		const dim = (text: string) => palette.fg("dim", text);
		const muted = (text: string) => palette.fg("muted", text);
		const fullState: FooterState = {
			...state,
			providerCount: 2,
			backgroundShells: 2,
			workspace: { cwd: "/home/dev/demo", homeDir: "/home/dev", branch: "main" },
			sessionName: "fix tests",
		};

		it("styles every segment independently, including padding and separators", () => {
			const [stats, location] = new Footer(palette, fullState).render(120);
			const left = [
				muted("↑12k"),
				muted("↓1.4k"),
				muted("R45k"),
				muted("W3.1k"),
				palette.fg("success", "CHR92.1%"),
				muted("$0.042"),
				muted("6.1%/200k"),
			].join(dim(" "));
			const model = palette.fg("text", "\x1b[1mclaude-sonnet-4-5\x1b[22m");
			expect(stats).toBe(
				dim("  ") +
					left +
					dim(" ".repeat(22)) +
					dim("(anthropic) ") +
					model +
					dim(" • ") +
					palette.fg("thinkingMedium", "medium") +
					dim(" • ") +
					palette.fg("borderAccent", "2 bash"),
			);
			expect(location).toBe(
				dim("  ") +
					palette.fg("border", "~/demo") +
					dim(" (") +
					muted("main") +
					dim(")") +
					dim(" ".repeat(94)) +
					palette.fg("success", "fix tests"),
			);
		});

		it.each([
			["off", "thinkingOff", "\x1b[1mthinking off\x1b[22m"],
			["minimal", "thinkingMinimal", "minimal"],
			["low", "thinkingLow", "low"],
			["medium", "thinkingMedium", "medium"],
			["high", "thinkingHigh", "high"],
			["xhigh", "thinkingXhigh", "xhigh"],
			["max", "thinkingMax", "max"],
		] as const)("uses the editor border colour for thinking level %s", (thinkingLevel, color, label) => {
			const [row] = new Footer(palette, { ...state, thinkingLevel }).render(100);
			expect(row).toContain(dim(" • ") + palette.fg(color, label));
		});

		it.each([
			[69, "error"],
			[70, "warning"],
			[89, "warning"],
			[90, "success"],
		] as const)("colours a %i%% cache hit rate with %s", (rate, color) => {
			const latestPrompt = { input: 100 - rate, cacheRead: rate, cacheWrite: 0 };
			const [row] = new Footer(palette, { ...state, latestPrompt }).render(80);
			expect(row).toContain(palette.fg(color, `CHR${rate.toFixed(1)}%`) + dim(" ") + muted("$0.042"));
		});

		it.each([
			[70, "70.0%/200k", "muted"],
			[71, "71.0%/200k", "warning"],
			[90, "90.0%/200k", "warning"],
			[91, "91.0%/200k", "error"],
			[undefined, "?/200k", "muted"],
		] as const)("colours context at %s percent and dims the missing-model hint", (contextPercent, label, color) => {
			const [row] = new Footer(palette, { ...state, contextPercent, model: undefined }).render(80);
			expect(row).toContain(palette.fg(color, label) + dim(" ".repeat(30 - label.length)) + dim("no-model"));
		});

		it("keeps truncated text styled without changing its visible width", () => {
			const footer = new Footer(palette, fullState);
			const [rightClipped] = footer.render(59);
			expect(rightClipped?.endsWith(`${dim("  ")}${palette.getFgAnsi("text")}\x1b[1mclaude\x1b[0m`)).toBe(true);
			expect(frame([rightClipped ?? ""])[0]).toBe("  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k  claude");
			const [rightDropped] = footer.render(53);
			expect(rightDropped?.endsWith(muted("6.1%/200k"))).toBe(true);
			expect(frame([rightDropped ?? ""])[0]).toBe("  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k");
			const [leftClipped] = footer.render(20);
			expect(leftClipped).toContain(`${palette.getFgAnsi("muted")}R4\x1b[0m${dim("...")}`);
			const [, locationClipped] = footer.render(26);
			expect(locationClipped).toContain(palette.fg("success", "fix tests"));
			expect(locationClipped).toContain(dim("..."));
			expect(frame([locationClipped ?? ""])[0]).toBe("  ~/demo (...  fix tests");
			const [, locationDropped] = footer.render(18);
			expect(frame([locationDropped ?? ""])[0]).toBe("       fix tests");
			const [, titleClipped] = footer.render(12);
			expect(frame([titleClipped ?? ""])[0]).toBe("    fix...");
		});
	});
});

describe("pending messages", () => {
	it("lists queued messages and the dequeue hint after a blank row", () => {
		const pending = new PendingMessages(theme);
		expect(pending.render(40)).toEqual([]);
		pending.setState({
			steering: ["also update the changelog"],
			followUp: ["then run the linter"],
			dequeueKey: "Alt+Up",
		});
		const rows = pending.render(60);
		expect(frame(rows)).toEqual([
			"",
			" Steering: also update the changelog",
			" Follow-up: then run the linter",
			" ↳ Alt+Up to edit all queued messages",
		]);
		expect(rows[1]).toContain(theme.getFgAnsi("dim"));
		for (const width of WIDTHS) expectExactWidth(pending.render(width), width);
	});

	it("shows only the first line of a message, truncated", () => {
		const pending = new PendingMessages(theme);
		pending.setState({ steering: ["first line\nsecond"], followUp: [], dequeueKey: "Alt+Up" });
		expect(frame(pending.render(18))[1]).toBe(" Steering: fir...");
	});
});

function keybindings(): KeybindingsManager {
	const manager = new TuiKeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.interrupt": { defaultKeys: "escape" },
		"app.exit": { defaultKeys: "ctrl+d" },
		"app.clipboard.pasteImage": { defaultKeys: "ctrl+v" },
		"app.tools.expand": { defaultKeys: "ctrl+o" },
		"app.message.dequeue": { defaultKeys: "alt+up" },
	});
	return {
		matches: (data, keybinding) => manager.matches(data, keybinding),
		getKeys: (keybinding) => manager.getKeys(keybinding),
		getDefinition: (keybinding) => manager.getDefinition(keybinding),
		getConflicts: () => manager.getConflicts(),
		setUserBindings: (bindings) => manager.setUserBindings(bindings),
		getUserBindings: () => manager.getUserBindings(),
		getResolvedBindings: () => manager.getResolvedBindings(),
		reload: () => manager.setUserBindings(manager.getUserBindings()),
		getEffectiveConfig: () => manager.getResolvedBindings(),
	};
}

function editor(rows = 30, embedWorkingStatus = false): CustomEditor {
	const terminal = new TestTerminal();
	terminal.rows = rows;
	return new CustomEditor(new TuiMainScreen(terminal), getEditorTheme(theme), keybindings(), { embedWorkingStatus });
}

class BorderIndicator extends Loader implements StatusIndicator {
	readonly kind = "working";

	renderInBorder(): string {
		return "Working";
	}

	renderSpinnerInBorder(): string {
		return "*";
	}

	dispose(): void {
		this.stop();
	}
}

describe("editor", () => {
	it("draws borders and the ❯ prompt with an inverse-space cursor when empty", () => {
		const rows = editor().render(80);
		expect(frame(rows)).toEqual(["─".repeat(80), "❯", "─".repeat(80)]);
		expect(rows[0]).toBe(theme.fg("borderMuted", "─".repeat(80)));
		expect(rows[1]?.startsWith(theme.fg("muted", "❯"))).toBe(true);
		expect(rows[1]).toContain(renderFakeCursor(" "));
	});

	it("keeps the marker on the first row of a draft and two spaces on the others", () => {
		const input = editor();
		input.setText("alpha beta gamma delta\nsecond line");
		expect(frame(input.render(40))).toEqual([
			"─".repeat(40),
			"❯ alpha beta gamma delta",
			"  second line",
			"─".repeat(40),
		]);
	});

	it("colours the borders bashMode while the draft is a ! command", () => {
		const input = editor();
		input.setText("  !ls");
		expect(input.render(20)[0]).toBe(theme.fg("bashMode", "─".repeat(20)));
	});

	it("shows hidden rows as `─── ↑ N more` / `─── ↓ N more` borders", () => {
		const input = editor(10);
		input.setText(Array.from(Array(12).keys(), (index) => `line ${index}`).join("\n"));
		const rows = frame(input.render(40));
		expect(rows[0]).toBe(`─── ↑ 7 more ${"─".repeat(27)}`);
		expect(rows).toHaveLength(7);
		expect(scrollBorder("↓", 3, 40)).toBe(`─── ↓ 3 more ${"─".repeat(27)}`);
		expect(scrollBorder("↓", 3, 8)).toBe("─── ↓...");
		expect(scrollBorder("↓", 3, 2)).toBe("..");
	});

	it("embeds a working status in the top border when asked to", () => {
		const input = editor(10, true);
		const indicator = new BorderIndicator(
			new TuiMainScreen(new TestTerminal()),
			(text) => text,
			(text) => text,
			"",
			{ frames: [] },
		);
		input.setWorkingStatusIndicator(indicator);
		expect(frame(input.render(30))[0]).toBe(`── Working ${"─".repeat(19)}`);
		input.setText(Array.from(Array(12).keys(), (index) => `line ${index}`).join("\n"));
		expect(frame(input.render(40))[0]).toBe(`── Working ── ↑ 7 more ${"─".repeat(17)}`);
		indicator.dispose();
		expect(frame(editor(10).render(20))[0]).toBe("─".repeat(20));
	});

	it("dispatches app actions to registered handlers", () => {
		const input = editor();
		const calls: string[] = [];
		input.onAction("app.tools.expand", () => calls.push("expand"));
		input.onEscape = () => calls.push("escape");
		input.onCtrlD = () => calls.push("exit");
		input.handleInput("\x0f");
		input.handleInput("\x1b");
		input.handleInput("\x04");
		input.onExtensionShortcut = (data) => data === "x";
		input.handleInput("x");
		expect(calls).toEqual(["expand", "escape", "exit"]);
		expect(input.getText()).toBe("");
		input.handleInput("y");
		expect(input.getText()).toBe("y");
	});

	it("fits every width", () => {
		for (const width of WIDTHS) {
			const input = editor();
			input.setText("some draft text 漢字");
			expectWithinWidth(input.render(width), width);
		}
	});
});

describe("shared components", () => {
	it("draws a dynamic border across the width", () => {
		expect(new DynamicBorder((text) => theme.fg("border", text)).render(5)).toEqual([theme.fg("border", "─────")]);
		expect(frame(new DynamicBorder((text) => text).render(0))).toEqual([""]);
	});

	it("derives the transcript's hint keys from the key bindings", () => {
		const hints = createKeybindingHints(theme, keybindings(), false);
		expect(chatKeysFrom(hints)).toEqual({ expand: "ctrl+o", interrupt: "escape", selectCancel: "escape/ctrl+c" });
	});

	it("formats key texts and hints", () => {
		expect(formatKeyText("alt+up", { capitalize: true })).toBe("Alt+Up");
		expect(formatKeyText("alt+up", { capitalize: true, macOS: true })).toBe("Option+Up");
		expect(formatKeyText("escape/ctrl+c")).toBe("escape/ctrl+c");
		const hints = createKeybindingHints(theme, keybindings(), true);
		expect(hints.keyText("app.tools.expand")).toBe("ctrl+o");
		expect(hints.keyDisplayText("app.message.dequeue")).toBe("Option+Up");
		expect(hints.keyHint("app.tools.expand", "to expand")).toBe(
			`${theme.fg("dim", "ctrl+o")}${theme.fg("muted", " to expand")}`,
		);
		expect(hints.rawKeyHint("alt+x", "go")).toBe(`${theme.fg("dim", "option+x")}${theme.fg("muted", " go")}`);
	});
});
