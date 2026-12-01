import { describe, expect, it } from "vitest";
import {
	AppKeybindingsManager,
	appKeybindingDefinitions,
	isKeyId,
	type KeybindingPlatform,
	keybindingDefinitions,
	parseKeybindingsConfig,
	usesWindowsKeybindings,
} from "../../src/ui/keybindings.ts";

const LINUX = { os: "linux", wsl: false } as const;
const MAC = { os: "darwin", wsl: false } as const;
const WINDOWS = { os: "win32", wsl: false } as const;
const WSL = { os: "linux", wsl: true } as const;

function manager(platform: KeybindingPlatform = LINUX, config?: unknown): AppKeybindingsManager {
	return new AppKeybindingsManager({ platform, readUserConfig: () => config });
}

describe("defaults", () => {
	it("defines the task shortcut alongside pi's default application bindings", () => {
		const keys = manager();
		expect(keys.getKeys("app.interrupt")).toEqual(["escape"]);
		expect(keys.getKeys("app.tools.expand")).toEqual(["ctrl+o"]);
		expect(keys.getKeys("app.tasks.detach")).toEqual(["ctrl+b"]);
		expect(keys.getKeys("app.model.cycleBackward")).toEqual(["shift+ctrl+p"]);
		expect(keys.getKeys("app.message.followUp")).toEqual(["alt+enter"]);
		expect(keys.getKeys("app.session.new")).toEqual([]);
		expect(keys.getKeys("tui.select.cancel")).toEqual(["escape", "ctrl+c"]);
		expect(Object.keys(appKeybindingDefinitions(LINUX))).toHaveLength(43);
	});

	it("uses the Windows defaults on Windows and under WSL", () => {
		expect(usesWindowsKeybindings(WINDOWS)).toBe(true);
		expect(usesWindowsKeybindings(WSL)).toBe(true);
		expect(usesWindowsKeybindings(MAC)).toBe(false);
		const windows = manager(WINDOWS);
		expect(windows.getKeys("app.model.cycleBackward")).toEqual(["alt+p"]);
		expect(windows.getKeys("app.message.dequeue")).toEqual(["alt+q"]);
		expect(windows.getKeys("app.clipboard.pasteImage")).toEqual(["alt+v", "ctrl+v"]);
		expect(windows.getKeys("app.suspend")).toEqual([]);
		expect(windows.getKeys("tui.editor.undo")).toEqual(["ctrl+z"]);
		expect(manager(WSL).getKeys("tui.editor.undo")).toEqual(["alt+z"]);
		expect(manager(WSL).getKeys("app.suspend")).toEqual(["ctrl+z"]);
	});

	it("orders the tree keys for macOS", () => {
		expect(manager(MAC).getKeys("app.tree.foldOrUp")).toEqual(["alt+left", "ctrl+left"]);
		expect(manager(LINUX).getKeys("app.tree.foldOrUp")).toEqual(["ctrl+left", "alt+left"]);
		expect(keybindingDefinitions(LINUX)["tui.altScreen.search"]?.defaultKeys).toBe("ctrl+shift+f");
	});

	it("matches key input through the configured keys", () => {
		const keys = manager();
		expect(keys.matches("\x0f", "app.tools.expand")).toBe(true);
		expect(keys.matches("\x1b", "app.interrupt")).toBe(true);
		expect(keys.matches("\x0f", "app.interrupt")).toBe(false);
	});

	it("formats display texts for hints, with option on macOS", () => {
		expect(manager().keyText("tui.select.cancel")).toBe("escape/ctrl+c");
		expect(manager(MAC).keyText("app.message.dequeue")).toBe("option+up");
		expect(manager(MAC).keyDisplayText("app.message.dequeue")).toBe("Option+Up");
		expect(manager().keyDisplayText("app.message.dequeue")).toBe("Alt+Up");
	});
});

describe("user overrides", () => {
	it("applies overrides and reports them in the effective configuration", () => {
		const keys = manager(LINUX, { "app.tools.expand": "ctrl+e", "app.session.new": ["ctrl+shift+n", "f2"] });
		expect(keys.getKeys("app.tools.expand")).toEqual(["ctrl+e"]);
		expect(keys.getEffectiveConfig()["app.session.new"]).toEqual(["ctrl+shift+n", "f2"]);
		expect(keys.matches("\x05", "app.tools.expand")).toBe(true);
		expect(keys.getProblems()).toEqual([]);
	});

	it("maps legacy names, letting the current name win", () => {
		const keys = manager(LINUX, { expandTools: "ctrl+e" });
		expect(keys.getKeys("app.tools.expand")).toEqual(["ctrl+e"]);
		const both = parseKeybindingsConfig(
			{ expandTools: "ctrl+e", "app.tools.expand": "ctrl+y" },
			keybindingDefinitions(LINUX),
		);
		expect(both.config).toEqual({ "app.tools.expand": "ctrl+y" });
		expect(both.problems).toEqual(['expandTools: ignored, "app.tools.expand" is also set']);
	});

	it("rejects unknown actions and malformed keys with a message each", () => {
		const parsed = parseKeybindingsConfig(
			{ $schema: "x", "app.nope": "ctrl+x", "app.clear": "hyper+c", "app.exit": 3, "app.suspend": ["ctrl+z", 4] },
			keybindingDefinitions(LINUX),
		);
		expect(parsed.config).toEqual({});
		expect(parsed.problems).toEqual([
			"app.nope: unknown action",
			'app.clear: expected a key id or a list of key ids, got "hyper+c"',
			"app.exit: expected a key id or a list of key ids, got 3",
			'app.suspend: expected a key id or a list of key ids, got ["ctrl+z",4]',
		]);
		expect(parseKeybindingsConfig([], keybindingDefinitions(LINUX)).problems).toHaveLength(1);
	});

	it("reports conflicts between overrides", () => {
		const keys = manager(LINUX, { "app.tools.expand": "ctrl+e", "app.thinking.toggle": "ctrl+e" });
		expect(keys.getConflicts()).toEqual([{ key: "ctrl+e", keybindings: ["app.tools.expand", "app.thinking.toggle"] }]);
	});

	it("reloads the overrides from the host", () => {
		let config: unknown = { "app.tools.expand": "ctrl+e" };
		const keys = new AppKeybindingsManager({ platform: LINUX, readUserConfig: () => config });
		config = undefined;
		keys.reload();
		expect(keys.getKeys("app.tools.expand")).toEqual(["ctrl+o"]);
	});

	it("validates key ids", () => {
		for (const key of [
			"a",
			"ctrl+a",
			"shift+ctrl+o",
			"ctrl++",
			"+",
			"pageUp",
			"alt+left",
			"f12",
			"super+shift+alt+ctrl+x",
		]) {
			expect(isKeyId(key), key).toBe(true);
		}
		for (const key of ["", "A", "ctrl+", "ctrl+ctrl+a", "hyper+a", "pageup", "ctrl+ab"]) {
			expect(isKeyId(key), key).toBe(false);
		}
	});
});
