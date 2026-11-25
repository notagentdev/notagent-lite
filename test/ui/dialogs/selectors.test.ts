import { describe, expect, it } from "vitest";
import { LoginDialog } from "../../../src/ui/dialogs/login-dialog.ts";
import { type ModelOption, ModelSelector } from "../../../src/ui/dialogs/model-selector.ts";
import { SettingsSelector } from "../../../src/ui/dialogs/settings-selector.ts";
import {
	createLoginSelector,
	createThemeSelector,
	createThinkingSelector,
	createTrustPrompt,
	createUserMessageSelector,
	type TrustChoice,
} from "../../../src/ui/dialogs/simple-selectors.ts";
import { expectExactWidth, frame, WIDTHS } from "../helpers.ts";
import { dialogContext, KEY, typeText } from "./dialog-helpers.ts";

const TINY: ModelOption = { provider: "local", id: "tiny", contextWindow: 0, reasoning: false };
const MODELS: ModelOption[] = [
	{
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		contextWindow: 200_000,
		reasoning: true,
	},
	{ provider: "openai", id: "gpt-5", contextWindow: 400_000, reasoning: true },
	TINY,
];

const rowsWith = (rows: readonly string[], text: string) => frame(rows).filter((row) => row.includes(text));

describe("model selector", () => {
	it("marks the current model, starts on it and shows context window and thinking support", () => {
		const ctx = dialogContext();
		const selector = new ModelSelector(ctx, {
			models: MODELS,
			current: { provider: "openai", id: "gpt-5" },
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		const rows = selector.render(80);
		expect(rowsWith(rows, "gpt-5")).toEqual([" → ✓ gpt-5 [openai] · 400k ctx · thinking"]);
		expect(rowsWith(rows, "sonnet")).toEqual([
			"     claude-sonnet-4-5 (Claude Sonnet 4.5) [anthropic] · 200k ctx · thinking",
		]);
		expect(rowsWith(rows, "tiny")).toEqual(["     tiny [local]"]);
	});

	it("filters by fuzzy search over provider, id and name and selects", () => {
		const selected: string[] = [];
		const selector = new ModelSelector(dialogContext(), {
			models: MODELS,
			onSelect: (model) => selected.push(model.id),
			onCancel: () => undefined,
		});
		typeText(selector, "sonnet");
		expect(rowsWith(selector.render(80), "[")).toEqual([
			" →   claude-sonnet-4-5 (Claude Sonnet 4.5) [anthropic] · 200k ctx · thinking",
		]);
		selector.handleInput(KEY.enter);
		typeText(selector, "zzzz");
		expect(frame(selector.render(80))).toContain("  No matching models");
		expect(selected).toEqual(["claude-sonnet-4-5"]);
	});

	it("switches between all and scoped models with tab", () => {
		const selector = new ModelSelector(dialogContext(), {
			models: MODELS,
			scopedModels: [TINY],
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		expect(frame(selector.render(80))).toContain(" Scope: all | scoped");
		selector.handleInput(KEY.tab);
		expect(rowsWith(selector.render(80), "[")).toEqual([" →   tiny [local]"]);
	});

	it("saves a default and cancels through callbacks", () => {
		const calls: string[] = [];
		const selector = new ModelSelector(dialogContext(), {
			models: MODELS,
			onSelect: () => undefined,
			onCancel: () => calls.push("cancel"),
			onSaveDefault: (model) => calls.push(`default ${model.id}`),
		});
		selector.handleInput(KEY.ctrlS);
		selector.handleInput(KEY.escape);
		expect(calls).toEqual(["default claude-sonnet-4-5", "cancel"]);
	});

	it("renders only the window of a 10 000-model list", () => {
		const models = Array.from(Array(10_000).keys(), (index) => ({
			provider: "p",
			id: `model-${index}`,
			contextWindow: 1000,
			reasoning: false,
		}));
		const selector = new ModelSelector(dialogContext(), {
			models,
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		const rows = selector.render(80);
		expect(selector.stats.itemRenders).toBe(10);
		expect(frame(rows)).toContain("  (1/10000)");
		selector.handleInput(KEY.pageDown);
		selector.render(80);
		expect(selector.stats.itemRenders).toBe(20);
	});
});

describe("list selectors", () => {
	it("lists thinking levels with descriptions, the current one marked", () => {
		const chosen: string[] = [];
		const selector = createThinkingSelector(dialogContext(), {
			levels: ["off", "low", "high"],
			current: "low",
			onSelect: (level) => chosen.push(level),
			onCancel: () => undefined,
		});
		expect(rowsWith(selector.render(80), "reasoning")).toEqual([
			"     off  No reasoning",
			" → ✓ low  Light reasoning (~2k tokens)",
			"     high  Deep reasoning (~16k tokens)",
		]);
		selector.handleInput(KEY.down);
		selector.handleInput(KEY.enter);
		expect(chosen).toEqual(["high"]);
	});

	it("previews themes while moving and restores the current one on cancel", () => {
		const previews: string[] = [];
		let cancelled = false;
		const selector = createThemeSelector(dialogContext(), {
			themes: ["dark", "light", "solar"],
			current: "dark",
			onPreview: (theme) => previews.push(theme),
			onSelect: () => undefined,
			onCancel: () => {
				cancelled = true;
			},
		});
		selector.handleInput(KEY.down);
		selector.handleInput(KEY.down);
		selector.handleInput(KEY.escape);
		expect(previews).toEqual(["light", "solar", "dark"]);
		expect(cancelled).toBe(true);
	});

	it("shows login providers with their state and searches them", () => {
		const ctx = dialogContext();
		const selector = createLoginSelector(ctx, {
			providers: [
				{ id: "anthropic", name: "Anthropic", state: "configured" },
				{ id: "openai", name: "OpenAI", state: "not-configured" },
			],
			onSelect: () => undefined,
			onCancel: () => undefined,
		});
		const rows = selector.render(60);
		expect(rowsWith(rows, "Anthropic")).toEqual([" →   Anthropic  ✓ configured"]);
		expect(rows.join("")).toContain(ctx.theme.fg("success", "✓ configured"));
		typeText(selector, "open");
		expect(rowsWith(selector.render(60), "configured")).toEqual([" →   OpenAI  not configured"]);
	});

	it("asks for project trust with three choices", () => {
		const choices: TrustChoice[] = [];
		const prompt = createTrustPrompt(dialogContext(), {
			cwd: "/work/demo",
			onSelect: (choice) => choices.push(choice),
			onCancel: () => undefined,
		});
		expect(frame(prompt.render(60)).slice(2, 8)).toEqual([
			" Trust this project?",
			" /work/demo",
			"",
			" →   Yes, for this session",
			"     Yes, and remember this project",
			"     No",
		]);
		prompt.handleInput(KEY.down);
		prompt.handleInput(KEY.enter);
		expect(choices).toEqual(["remember"]);
	});

	it("starts the fork selector on the latest user message", () => {
		const chosen: string[] = [];
		const selector = createUserMessageSelector(dialogContext(), {
			messages: [
				{ entryId: "u1", text: "first\nquestion" },
				{ entryId: "u2", text: "second" },
			],
			onSelect: (id) => chosen.push(id),
			onCancel: () => undefined,
		});
		expect(rowsWith(selector.render(60), "first")).toEqual(["     first question"]);
		selector.handleInput(KEY.enter);
		expect(chosen).toEqual(["u2"]);
	});
});

describe("settings selector", () => {
	it("cycles boolean and enum settings and reports typed values", () => {
		const changes: [string, boolean | string][] = [];
		const selector = new SettingsSelector(dialogContext(), {
			settings: [
				{ kind: "boolean", id: "quiet", label: "Quiet startup", value: false },
				{ kind: "enum", id: "style", label: "Block style", value: "dot", values: ["dot", "badge"] },
			],
			onChange: (id, value) => changes.push([id, value]),
			onClose: () => undefined,
		});
		const rows = frame(selector.render(60));
		expect(rows[2]).toBe(" Settings");
		expect(rows.some((row) => row.includes("Quiet startup") && row.includes("false"))).toBe(true);
		selector.handleInput(KEY.enter);
		selector.handleInput(KEY.down);
		selector.handleInput(KEY.enter);
		expect(changes).toEqual([
			["quiet", true],
			["style", "badge"],
		]);
	});
});

describe("login dialog", () => {
	it("shows the URL, asks for a code and reports progress", async () => {
		const dialog = new LoginDialog(dialogContext(), {
			providerName: "Anthropic",
			hyperlinks: false,
			onCancel: () => undefined,
		});
		dialog.showAuth("https://example.com/auth", "Paste the code shown after login.");
		const code = dialog.requestInput("Authorization code:", "abc123");
		typeText(dialog, " xyz ");
		dialog.handleInput(KEY.enter);
		await expect(code).resolves.toBe("xyz");
		dialog.showProgress("Exchanging code…");
		expect(frame(dialog.render(60)).slice(2, 11)).toEqual([
			" Log in to Anthropic",
			"",
			" Open this URL in your browser:",
			" https://example.com/auth",
			" Paste the code shown after login.",
			" Authorization code:",
			" ✓ submitted",
			" Exchanging code…",
			"",
		]);
	});

	it("aborts its signal and rejects a pending input on cancel", async () => {
		let cancelled = false;
		const dialog = new LoginDialog(dialogContext(), {
			providerName: "X",
			hyperlinks: true,
			onCancel: () => {
				cancelled = true;
			},
		});
		dialog.showDeviceCode("https://example.com/device", "ABCD-1234");
		expect(dialog.render(60).join("")).toContain("\x1b]8;;https://example.com/device");
		const code = dialog.requestInput("Code:");
		dialog.handleInput(KEY.escape);
		await expect(code).rejects.toThrow("Login cancelled");
		expect(dialog.signal.aborted).toBe(true);
		expect(cancelled).toBe(true);
	});
});

describe("width", () => {
	it("fits every row of every selector", () => {
		const ctx = dialogContext();
		const long = "漢字 a long label that keeps going and going ".repeat(4);
		for (const width of WIDTHS) {
			const models = [{ provider: long, id: long, name: long, contextWindow: 1000, reasoning: true }];
			expectExactWidth(
				new ModelSelector(ctx, { models, onSelect: () => undefined, onCancel: () => undefined }).render(width),
				width,
			);
			expectExactWidth(
				createTrustPrompt(ctx, { cwd: long, onSelect: () => undefined, onCancel: () => undefined }).render(width),
				width,
			);
			const login = new LoginDialog(ctx, { providerName: long, hyperlinks: false, onCancel: () => undefined });
			login.showAuth(`https://example.com/${"x".repeat(200)}`, long);
			expectExactWidth(login.render(width), width);
			expectExactWidth(
				new SettingsSelector(ctx, {
					settings: [{ kind: "enum", id: "a", label: long, value: long, values: [long] }],
					onChange: () => undefined,
					onClose: () => undefined,
				}).render(width),
				width,
			);
		}
	});
});
