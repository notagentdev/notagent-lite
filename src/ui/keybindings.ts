import {
	Key,
	type Keybinding,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type KeybindingsConfig,
	type KeyId,
	TUI_KEYBINDINGS,
	KeybindingsManager as TuiKeybindingsManager,
} from "@notagent-lite/tui";
import { formatKeys } from "./shared/keybinding-hints.ts";
import type { AppKeybinding, KeybindingsManager } from "./types.ts";

/** The platform facts the default key bindings depend on; passed in, never looked up. */
export interface KeybindingPlatform {
	readonly os: NodeJS.Platform;
	/** Running under the Windows Subsystem for Linux (whose terminals deliver Windows-style keys). */
	readonly wsl: boolean;
}

/** Windows and WSL terminals cannot deliver some combinations, so their defaults differ. */
export function usesWindowsKeybindings(platform: KeybindingPlatform): boolean {
	return platform.os === "win32" || (platform.os === "linux" && platform.wsl);
}

/** pi's application key bindings with their defaults on a platform; the ids are the extension contract. */
export function appKeybindingDefinitions(platform: KeybindingPlatform): Record<AppKeybinding, KeybindingDefinition> {
	const windows = usesWindowsKeybindings(platform);
	const mac = platform.os === "darwin";
	return {
		"app.interrupt": { defaultKeys: "escape", description: "Cancel completion or interrupt the current operation" },
		"app.clear": { defaultKeys: "ctrl+c", description: "Clear editor (press twice to exit)" },
		"app.exit": { defaultKeys: "ctrl+d", description: "Exit when editor is empty" },
		"app.suspend": { defaultKeys: platform.os === "win32" ? [] : "ctrl+z", description: "Suspend to background" },
		"app.thinking.cycle": { defaultKeys: "shift+tab", description: "Cycle thinking level" },
		"app.thinking.save": { defaultKeys: "ctrl+s", description: "Save thinking level" },
		"app.model.cycleForward": { defaultKeys: "ctrl+p", description: "Cycle to next model" },
		"app.model.cycleBackward": {
			defaultKeys: windows ? "alt+p" : "shift+ctrl+p",
			description: "Cycle to previous model",
		},
		"app.model.select": { defaultKeys: "ctrl+l", description: "Open model selector" },
		"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
		"app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Toggle thinking blocks" },
		"app.session.toggleNamedFilter": { defaultKeys: "ctrl+n", description: "Toggle named session filter" },
		"app.editor.external": { defaultKeys: "ctrl+g", description: "Open external editor" },
		"app.message.copy": { defaultKeys: "ctrl+x", description: "Copy selection or last assistant message" },
		"app.message.followUp": { defaultKeys: windows ? "ctrl+q" : "alt+enter", description: "Queue follow-up message" },
		"app.message.dequeue": { defaultKeys: windows ? "alt+q" : "alt+up", description: "Restore queued messages" },
		"app.clipboard.pasteImage": {
			defaultKeys: windows ? ["alt+v", "ctrl+v"] : "ctrl+v",
			description: "Paste files on macOS, images, or text from clipboard",
		},
		"app.session.new": { defaultKeys: [], description: "Start a new session" },
		"app.session.tree": { defaultKeys: [], description: "Open session tree" },
		"app.session.fork": { defaultKeys: [], description: "Fork current session" },
		"app.session.resume": { defaultKeys: [], description: "Resume a session" },
		"app.tree.foldOrUp": {
			defaultKeys: mac ? ["alt+left", "ctrl+left"] : ["ctrl+left", "alt+left"],
			description: "Fold tree branch or move up",
		},
		"app.tree.unfoldOrDown": {
			defaultKeys: mac ? ["alt+right", "ctrl+right"] : ["ctrl+right", "alt+right"],
			description: "Unfold tree branch or move down",
		},
		"app.tree.editLabel": { defaultKeys: "shift+l", description: "Edit tree label" },
		"app.tree.toggleLabelTimestamp": { defaultKeys: "shift+t", description: "Toggle tree label timestamps" },
		"app.session.togglePath": { defaultKeys: "ctrl+p", description: "Toggle session path display" },
		"app.session.toggleSort": { defaultKeys: "ctrl+s", description: "Toggle session sort mode" },
		"app.session.rename": { defaultKeys: "ctrl+r", description: "Rename session" },
		"app.session.delete": { defaultKeys: "ctrl+d", description: "Delete session" },
		"app.session.deleteNoninvasive": {
			defaultKeys: "ctrl+backspace",
			description: "Delete session when query is empty",
		},
		"app.models.save": { defaultKeys: "ctrl+s", description: "Save selected model as default" },
		"app.models.enableAll": { defaultKeys: "ctrl+a", description: "Enable all models" },
		"app.models.clearAll": { defaultKeys: "ctrl+x", description: "Clear all models" },
		"app.models.toggleProvider": { defaultKeys: "ctrl+p", description: "Toggle all models for provider" },
		"app.models.reorderUp": { defaultKeys: "alt+up", description: "Move model up in order" },
		"app.models.reorderDown": { defaultKeys: "alt+down", description: "Move model down in order" },
		"app.tree.filter.default": { defaultKeys: "ctrl+d", description: "Tree filter: default view" },
		"app.tree.filter.noTools": { defaultKeys: "ctrl+t", description: "Tree filter: hide tool results" },
		"app.tree.filter.userOnly": { defaultKeys: "ctrl+u", description: "Tree filter: user messages only" },
		"app.tree.filter.labeledOnly": { defaultKeys: "ctrl+l", description: "Tree filter: labeled entries only" },
		"app.tree.filter.all": { defaultKeys: "ctrl+a", description: "Tree filter: show all entries" },
		"app.tree.filter.cycleForward": { defaultKeys: "ctrl+o", description: "Tree filter: cycle forward" },
		"app.tree.filter.cycleBackward": { defaultKeys: "shift+ctrl+o", description: "Tree filter: cycle backward" },
	};
}

/** Every key binding: the renderer's, with pi's platform overrides, then the application's. */
export function keybindingDefinitions(platform: KeybindingPlatform): KeybindingDefinitions {
	const windows = usesWindowsKeybindings(platform);
	return {
		...TUI_KEYBINDINGS,
		"tui.editor.undo": {
			...TUI_KEYBINDINGS["tui.editor.undo"],
			defaultKeys: platform.os === "win32" ? "ctrl+z" : windows ? "alt+z" : "ctrl+-",
		},
		"tui.altScreen.previousPrompt": {
			...TUI_KEYBINDINGS["tui.altScreen.previousPrompt"],
			defaultKeys: windows ? "ctrl+up" : ["ctrl+shift+up", "ctrl+up"],
		},
		"tui.altScreen.nextPrompt": {
			...TUI_KEYBINDINGS["tui.altScreen.nextPrompt"],
			defaultKeys: windows ? "ctrl+down" : ["ctrl+shift+down", "ctrl+down"],
		},
		"tui.altScreen.search": {
			...TUI_KEYBINDINGS["tui.altScreen.search"],
			defaultKeys: windows ? "ctrl+f" : "ctrl+shift+f",
		},
		...appKeybindingDefinitions(platform),
	};
}

/** Names of older pi keybinding files, mapped to the current action ids. */
const LEGACY_NAMES: Readonly<Record<string, Keybinding>> = {
	cursorUp: "tui.editor.cursorUp",
	cursorDown: "tui.editor.cursorDown",
	cursorLeft: "tui.editor.cursorLeft",
	cursorRight: "tui.editor.cursorRight",
	cursorWordLeft: "tui.editor.cursorWordLeft",
	cursorWordRight: "tui.editor.cursorWordRight",
	cursorLineStart: "tui.editor.cursorLineStart",
	cursorLineEnd: "tui.editor.cursorLineEnd",
	jumpForward: "tui.editor.jumpForward",
	jumpBackward: "tui.editor.jumpBackward",
	pageUp: "tui.editor.pageUp",
	pageDown: "tui.editor.pageDown",
	deleteCharBackward: "tui.editor.deleteCharBackward",
	deleteCharForward: "tui.editor.deleteCharForward",
	deleteWordBackward: "tui.editor.deleteWordBackward",
	deleteWordForward: "tui.editor.deleteWordForward",
	deleteToLineStart: "tui.editor.deleteToLineStart",
	deleteToLineEnd: "tui.editor.deleteToLineEnd",
	yank: "tui.editor.yank",
	yankPop: "tui.editor.yankPop",
	undo: "tui.editor.undo",
	newLine: "tui.input.newLine",
	submit: "tui.input.submit",
	tab: "tui.input.tab",
	copy: "tui.input.copy",
	selectUp: "tui.select.up",
	selectDown: "tui.select.down",
	selectPageUp: "tui.select.pageUp",
	selectPageDown: "tui.select.pageDown",
	selectConfirm: "tui.select.confirm",
	selectCancel: "tui.select.cancel",
	interrupt: "app.interrupt",
	clear: "app.clear",
	exit: "app.exit",
	suspend: "app.suspend",
	cycleThinkingLevel: "app.thinking.cycle",
	cycleModelForward: "app.model.cycleForward",
	cycleModelBackward: "app.model.cycleBackward",
	selectModel: "app.model.select",
	expandTools: "app.tools.expand",
	toggleThinking: "app.thinking.toggle",
	toggleSessionNamedFilter: "app.session.toggleNamedFilter",
	externalEditor: "app.editor.external",
	followUp: "app.message.followUp",
	dequeue: "app.message.dequeue",
	pasteImage: "app.clipboard.pasteImage",
	newSession: "app.session.new",
	tree: "app.session.tree",
	fork: "app.session.fork",
	resume: "app.session.resume",
	treeFoldOrUp: "app.tree.foldOrUp",
	treeUnfoldOrDown: "app.tree.unfoldOrDown",
	treeEditLabel: "app.tree.editLabel",
	treeToggleLabelTimestamp: "app.tree.toggleLabelTimestamp",
	toggleSessionPath: "app.session.togglePath",
	toggleSessionSort: "app.session.toggleSort",
	renameSession: "app.session.rename",
	deleteSession: "app.session.delete",
	deleteSessionNoninvasive: "app.session.deleteNoninvasive",
};

/** The user's overrides, checked: what applies, and what was rejected and why. */
export interface ParsedKeybindings {
	readonly config: KeybindingsConfig;
	readonly problems: readonly string[];
}

const MODIFIERS = ["ctrl", "shift", "alt", "super"];
const BASE_KEYS = new Set<string>(Object.values(Key).flatMap((value) => (typeof value === "string" ? [value] : [])));

/** Whether a string is a key id: up to four distinct modifiers joined by `+`, then a base key. */
export function isKeyId(value: string): value is KeyId {
	const base = value === "+" || value.endsWith("++") ? "+" : value.slice(value.lastIndexOf("+") + 1);
	if (!BASE_KEYS.has(base) && !/^[a-z0-9]$/.test(base)) return false;
	const modifierPart = value.slice(0, value.length - base.length);
	const modifiers = modifierPart === "" ? [] : modifierPart.slice(0, -1).split("+");
	return modifiers.every((modifier) => MODIFIERS.includes(modifier)) && new Set(modifiers).size === modifiers.length;
}

/**
 * Checks the parsed content of `keybindings.json`: legacy names are mapped to current ids (a current id wins over
 * its legacy name), unknown actions and malformed keys are rejected with a message each.
 */
export function parseKeybindingsConfig(raw: unknown, definitions: KeybindingDefinitions): ParsedKeybindings {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { config: {}, problems: ["keybindings.json: expected an object of action ids and keys"] };
	}
	const config: KeybindingsConfig = {};
	const problems: string[] = [];
	const entries = Object.entries(raw);
	const present = new Set(entries.map(([name]) => name));
	for (const [name, value] of entries) {
		if (name === "$schema") continue;
		const action = LEGACY_NAMES[name] ?? name;
		if (action !== name && present.has(action)) {
			problems.push(`${name}: ignored, "${action}" is also set`);
			continue;
		}
		if (!Object.hasOwn(definitions, action)) {
			problems.push(`${name}: unknown action`);
			continue;
		}
		const keys = typeof value === "string" ? [value] : value;
		if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string" && isKeyId(key))) {
			problems.push(`${name}: expected a key id or a list of key ids, got ${JSON.stringify(value)}`);
			continue;
		}
		config[action] = typeof value === "string" ? keys[0] : keys;
	}
	return { config, problems };
}

const editorKeys = Object.keys(TUI_KEYBINDINGS).filter((id) => id.startsWith("tui.editor."));
const fullscreenKeys = Object.keys(TUI_KEYBINDINGS).filter((id) => id.startsWith("tui.altScreen."));
const selectionKeys = Object.keys(TUI_KEYBINDINGS).filter((id) => id.startsWith("tui.select."));
const treeKeys = [
	"app.tree.foldOrUp",
	"app.tree.unfoldOrDown",
	"app.tree.editLabel",
	"app.tree.toggleLabelTimestamp",
	"app.tree.filter.default",
	"app.tree.filter.noTools",
	"app.tree.filter.userOnly",
	"app.tree.filter.labeledOnly",
	"app.tree.filter.all",
	"app.tree.filter.cycleForward",
	"app.tree.filter.cycleBackward",
];

const HOTKEY_GROUPS: readonly (readonly [title: string, actions: readonly string[]])[] = [
	["Editing", [...editorKeys, "tui.input.newLine", "tui.input.tab", "app.clipboard.pasteImage", "app.editor.external"]],
	["Sending and queueing", ["tui.input.submit", "app.message.followUp", "app.message.dequeue"]],
	["Interrupting and leaving", ["app.interrupt", "app.clear", "app.exit", "app.suspend"]],
	[
		"Models and thinking",
		["app.model.select", "app.model.cycleForward", "app.model.cycleBackward", "app.thinking.cycle"],
	],
	["Sessions", ["app.session.new", "app.session.tree", "app.session.fork", "app.session.resume"]],
	["Display", ["app.tools.expand", "app.thinking.toggle", "app.message.copy"]],
	["Fullscreen display", fullscreenKeys],
	["Select model (/model)", [...selectionKeys, "tui.input.tab", "app.models.save"]],
	[
		"Resume session (/resume)",
		[
			...selectionKeys,
			"tui.input.tab",
			"app.session.toggleSort",
			"app.session.toggleNamedFilter",
			"app.session.togglePath",
		],
	],
	["Session tree (/tree)", [...selectionKeys, ...treeKeys]],
	["Thinking level (/thinking)", selectionKeys],
	["Settings (/settings)", selectionKeys],
	["Theme (/theme)", selectionKeys],
	["Fork from message (/fork)", selectionKeys],
	["Summarize branch?", selectionKeys],
];

const HOTKEY_DESCRIPTIONS: Readonly<Record<string, string>> = {
	"tui.editor.yank": "Paste the most recently deleted text",
	"tui.editor.yankPop": "Cycle through deleted text after pasting",
	"tui.input.tab": "Complete a path or command",
	"tui.input.submit": "Send message or queue it as steering while busy",
};

export interface AppKeybindingsOptions {
	readonly platform: KeybindingPlatform;
	/** Returns the current parsed content of `keybindings.json` (undefined when there is none); `reload()` calls it. */
	readonly readUserConfig: () => unknown;
}

/**
 * The application's key bindings: pi's action ids and platform defaults, the user's overrides, conflicts between
 * overrides, and the display texts hints show.
 */
export class AppKeybindingsManager extends TuiKeybindingsManager implements KeybindingsManager {
	private readonly platform: KeybindingPlatform;
	private readonly readUserConfig: () => unknown;
	private readonly definitionsById: KeybindingDefinitions;
	private problems: readonly string[] = [];

	constructor(options: AppKeybindingsOptions) {
		const definitions = keybindingDefinitions(options.platform);
		super(definitions);
		this.platform = options.platform;
		this.readUserConfig = options.readUserConfig;
		this.definitionsById = definitions;
		this.reload();
	}

	/** Reads the overrides again. */
	reload(): void {
		const raw = this.readUserConfig();
		const parsed = raw === undefined ? { config: {}, problems: [] } : parseKeybindingsConfig(raw, this.definitionsById);
		this.problems = parsed.problems;
		this.setUserBindings(parsed.config);
	}

	getEffectiveConfig(): KeybindingsConfig {
		return this.getResolvedBindings();
	}

	/** A reference for the editor and active application controls, using the current key assignments. */
	formatHotkeys(): string {
		const effective = this.getEffectiveConfig();
		return HOTKEY_GROUPS.flatMap(([title, actions]) => {
			const lines = actions.flatMap((id) => {
				const assigned = effective[id];
				if (!assigned?.length) return [];
				const keys = formatKeys(Array.isArray(assigned) ? assigned : [assigned], {
					capitalize: true,
					macOS: this.platform.os === "darwin",
				});
				const description =
					id === "tui.input.tab" && title === "Select model (/model)"
						? "Switch between scoped and all models"
						: id === "tui.input.tab" && title === "Resume session (/resume)"
							? "Switch between current directory and all sessions"
							: (HOTKEY_DESCRIPTIONS[id] ?? this.definitionsById[id]?.description);
				return description ? [`${keys}  ${description}`] : [];
			});
			return lines.length ? [[title, ...lines].join("\n")] : [];
		}).join("\n\n");
	}

	/** Why entries of the user's file were not applied. */
	getProblems(): readonly string[] {
		return this.problems;
	}

	/** Configured keys of an action for display: `ctrl+o`, `escape/ctrl+c`, `option+up` on macOS. */
	keyText(keybinding: Keybinding): string {
		return formatKeys(this.getKeys(keybinding), { macOS: this.platform.os === "darwin" });
	}

	/** Like {@link keyText}, capitalised: `Option+Up`. */
	keyDisplayText(keybinding: Keybinding): string {
		return formatKeys(this.getKeys(keybinding), {
			capitalize: true,
			macOS: this.platform.os === "darwin",
		});
	}
}
