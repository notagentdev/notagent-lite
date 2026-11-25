import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessageEventStream,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Box, Keybinding, matchesKey, Text, truncateToWidth, visibleWidth } from "@notagent-lite/tui";
import type { Type } from "typebox";
import { expectTypeOf, test } from "vitest";
import type {
	DefineTool,
	ExtensionAPI,
	ExtensionFactory,
	ExtensionUIContext,
	IsToolCallEventType,
	SessionBeforeSwitchEvent,
} from "../../src/extensions/types.ts";
import type {
	BashExecutionMessage,
	BranchSummaryMessage,
	CompactionSummaryMessage,
	CustomMessage,
	SessionMessageEntry,
} from "../../src/session/types.ts";
import type { AppKeybinding, CustomEditorConstructor } from "../../src/ui/types.ts";

// Factories are compiled without being invoked. Dependencies used by the examples are passed
// as typed parameters so the test can run before the coding-agent runtime helpers exist.

// Adapted from structured-output.ts.
interface StructuredOutputDetails {
	headline: string;
	summary: string;
	actionItems: string[];
}

function structuredOutput(defineTool: DefineTool, types: typeof Type, TextComponent: typeof Text) {
	return (pi: ExtensionAPI) => {
		const structuredOutputTool = defineTool({
			name: "structured_output",
			label: "Structured Output",
			description:
				"Return a final structured answer. Use this as your last action when the user asks for structured output or a machine-readable summary.",
			promptSnippet: "Emit a final structured answer as a terminating tool result",
			promptGuidelines: [
				"Use structured_output as your final action when the user asks for structured output, JSON-like output, or a machine-readable summary.",
				"After calling structured_output, do not emit another assistant response in the same turn.",
			],
			parameters: types.Object({
				headline: types.String({ description: "Short title for the result" }),
				summary: types.String({ description: "One-paragraph summary" }),
				actionItems: types.Array(types.String(), { description: "Concrete next steps or key bullets" }),
			}),

			async execute(toolCallId, params) {
				return {
					content: [{ type: "text", text: `Saved structured output: ${params.headline}` }],
					details: {
						headline: params.headline,
						summary: params.summary,
						actionItems: params.actionItems,
					} satisfies StructuredOutputDetails,
					terminate: true,
				};
			},

			renderResult(result, options, theme) {
				const details = result.details as StructuredOutputDetails | undefined;
				if (!details) {
					const text = result.content[0];
					return new TextComponent(text?.type === "text" ? text.text : "", 0, 0);
				}

				const lines = [
					theme.fg("toolTitle", theme.bold(details.headline)),
					theme.fg("text", details.summary),
					"",
					...details.actionItems.map((item, index) => theme.fg("muted", `${index + 1}. ${item}`)),
				];
				return new TextComponent(lines.join("\n"), 0, 0);
			},
		});
		pi.registerTool(structuredOutputTool);
	};
}

// Adapted from timed-confirm.ts.
function timedConfirm(pi: ExtensionAPI) {
	// Simple approach: use timeout option (recommended)
	pi.registerCommand("timed", {
		description: "Show a timed confirmation dialog (auto-cancels in 5s with countdown)",
		handler: async (args, ctx) => {
			const confirmed = await ctx.ui.confirm(
				"Timed Confirmation",
				"This dialog will auto-cancel in 5 seconds. Confirm?",
				{ timeout: 5000 },
			);

			if (confirmed) {
				ctx.ui.notify("Confirmed by user!", "info");
			} else {
				ctx.ui.notify("Cancelled or timed out", "info");
			}
		},
	});

	pi.registerCommand("timed-select", {
		description: "Show a timed select dialog (auto-cancels in 10s with countdown)",
		handler: async (args, ctx) => {
			const choice = await ctx.ui.select("Pick an option", ["Option A", "Option B", "Option C"], { timeout: 10000 });

			if (choice) {
				ctx.ui.notify(`Selected: ${choice}`, "info");
			} else {
				ctx.ui.notify("Selection cancelled or timed out", "info");
			}
		},
	});

	// Manual approach: use AbortSignal for more control
	pi.registerCommand("timed-signal", {
		description: "Show a timed confirm using AbortSignal (manual approach)",
		handler: async (args, ctx) => {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 5000);

			ctx.ui.notify("Dialog will auto-cancel in 5 seconds...", "info");

			const confirmed = await ctx.ui.confirm(
				"Timed Confirmation",
				"This dialog will auto-cancel in 5 seconds. Confirm?",
				{ signal: controller.signal },
			);

			clearTimeout(timeoutId);

			if (confirmed) {
				ctx.ui.notify("Confirmed by user!", "info");
			} else if (controller.signal.aborted) {
				ctx.ui.notify("Dialog timed out (auto-cancelled)", "warning");
			} else {
				ctx.ui.notify("Cancelled by user", "info");
			}
		},
	});
}

// Adapted from permission-gate.ts, using the public guard signature to narrow the built-in tool.
function permissionGate(isToolCallEventType: IsToolCallEventType) {
	return (pi: ExtensionAPI) => {
		const dangerousPatterns = [/\brm\s+(-rf?|--recursive)/i, /\bsudo\b/i, /\b(chmod|chown)\b.*777/i];

		pi.on("tool_call", async (event, ctx) => {
			if (!isToolCallEventType("bash", event)) return undefined;

			const command = event.input.command;
			const isDangerous = dangerousPatterns.some((p) => p.test(command));

			if (isDangerous) {
				if (!ctx.hasUI) {
					// In non-interactive mode, block by default
					return { block: true, reason: "Dangerous command blocked (no UI for confirmation)" };
				}

				const choice = await ctx.ui.select(`⚠️ Dangerous command:\n\n  ${command}\n\nAllow?`, ["Yes", "No"]);

				if (choice !== "Yes") {
					return { block: true, reason: "Blocked by user" };
				}
			}

			return undefined;
		});
	};
}

// Adapted from the extension entry point in custom-provider-anthropic/index.ts.
function customProvider(
	loginAnthropic: (callbacks: OAuthLoginCallbacks) => Promise<OAuthCredentials>,
	refreshAnthropicToken: (credentials: OAuthCredentials, signal: AbortSignal) => Promise<OAuthCredentials>,
	streamCustomAnthropic: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream,
) {
	return (pi: ExtensionAPI) => {
		pi.registerProvider("custom-anthropic", {
			baseUrl: "https://api.anthropic.com",
			apiKey: "$CUSTOM_ANTHROPIC_API_KEY",
			api: "custom-anthropic-api",

			models: [
				{
					id: "claude-opus-4-5",
					name: "Claude Opus 4.5 (Custom)",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
					contextWindow: 200000,
					maxTokens: 64000,
				},
				{
					id: "claude-sonnet-4-5",
					name: "Claude Sonnet 4.5 (Custom)",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
					contextWindow: 200000,
					maxTokens: 64000,
				},
			],

			oauth: {
				name: "Custom Anthropic (Claude Pro/Max)",
				login: loginAnthropic,
				refreshToken: refreshAnthropicToken,
				getApiKey: (cred) => cred.access,
			},

			streamSimple: streamCustomAnthropic,
		});
	};
}

// Adapted from modal-editor.ts.
function modalEditor(
	CustomEditor: CustomEditorConstructor,
	matchKey: typeof matchesKey,
	truncate: typeof truncateToWidth,
	measureWidth: typeof visibleWidth,
) {
	// Normal mode key mappings: key -> escape sequence (or null for mode switch)
	const NORMAL_KEYS: Record<string, string | null> = {
		h: "\x1b[D", // left
		j: "\x1b[B", // down
		k: "\x1b[A", // up
		l: "\x1b[C", // right
		"0": "\x01", // line start
		$: "\x05", // line end
		x: "\x1b[3~", // delete char
		i: null, // insert mode
		a: null, // append (insert + right)
	};

	class ModalEditor extends CustomEditor {
		private mode: "normal" | "insert" = "insert";

		override handleInput(data: string): void {
			// Escape toggles to normal mode, or passes through for app handling
			if (matchKey(data, "escape")) {
				if (this.mode === "insert") {
					this.mode = "normal";
				} else {
					super.handleInput(data); // abort agent, etc.
				}
				return;
			}

			// Insert mode: pass everything through
			if (this.mode === "insert") {
				super.handleInput(data);
				return;
			}

			// Normal mode: check mapped keys
			if (data in NORMAL_KEYS) {
				const seq = NORMAL_KEYS[data];
				if (data === "i") {
					this.mode = "insert";
				} else if (data === "a") {
					this.mode = "insert";
					super.handleInput("\x1b[C"); // move right first
				} else if (seq) {
					super.handleInput(seq);
				}
				return;
			}

			// Pass control sequences (ctrl+c, etc.) to super, ignore printable chars
			if (data.length === 1 && data.charCodeAt(0) >= 32) return;
			super.handleInput(data);
		}

		override render(width: number): string[] {
			const lines = super.render(width);
			if (lines.length === 0) return lines;

			// Add mode indicator to bottom border
			const label = this.mode === "normal" ? " NORMAL " : " INSERT ";
			const last = lines.length - 1;
			const bottom = lines[last];
			if (bottom !== undefined && measureWidth(bottom) >= label.length) {
				lines[last] = truncate(bottom, width - label.length, "") + label;
			}
			return lines;
		}
	}
	return (pi: ExtensionAPI) => {
		pi.on("session_start", (event, ctx) => {
			ctx.ui.setEditorComponent((tui, theme, kb) => new ModalEditor(tui, theme, kb));
		});
	};
}

// Adapted from message-renderer.ts.
function messageRenderer(BoxComponent: typeof Box, TextComponent: typeof Text) {
	return (pi: ExtensionAPI) => {
		// Register custom renderer for "status-update" messages
		pi.registerMessageRenderer("status-update", (message, { expanded, outputPad }, theme) => {
			const details = message.details as { level: string; timestamp: number } | undefined;
			const level = details?.level ?? "info";

			// Color based on level
			const color = level === "error" ? "error" : level === "warn" ? "warning" : "success";
			const prefix = theme.fg(color, `[${level.toUpperCase()}]`);

			let text = `${prefix} ${message.content}`;

			// Show timestamp when expanded
			if (expanded && details?.timestamp) {
				const time = new Date(details.timestamp).toLocaleTimeString();
				text += `\n${theme.fg("dim", `  at ${time}`)}`;
			}

			// Use Box with customMessageBg for consistent styling
			const box = new BoxComponent(outputPad, 1, (t) => theme.bg("customMessageBg", t));
			box.addChild(new TextComponent(text, 0, 0));
			return box;
		});

		// Command to send status messages
		pi.registerCommand("status", {
			description: "Send a status message (usage: /status [warn|error] message)",
			handler: async (args, ctx) => {
				const parts = args.trim().split(/\s+/);
				let level = "info";
				let content = args.trim();

				// Check for level prefix
				if (parts[0] === "warn" || parts[0] === "error") {
					level = parts[0];
					content = parts.slice(1).join(" ") || "Status update";
				}

				pi.sendMessage({
					customType: "status-update",
					content,
					display: true,
					details: { level, timestamp: Date.now() },
				});
			},
		});
	};
}

// Adapted from confirm-destructive.ts.
function confirmDestructive(pi: ExtensionAPI) {
	pi.on("session_before_switch", async (event: SessionBeforeSwitchEvent, ctx) => {
		if (!ctx.hasUI) return;

		if (event.reason === "new") {
			const confirmed = await ctx.ui.confirm("Clear session?", "This will delete all messages in the current session.");

			if (!confirmed) {
				ctx.ui.notify("Clear cancelled", "info");
				return { cancel: true };
			}
			return;
		}

		// reason === "resume" - check if there are unsaved changes (messages since last assistant response)
		const entries = ctx.sessionManager.getEntries();
		const hasUnsavedWork = entries.some(
			(e): e is SessionMessageEntry => e.type === "message" && e.message.role === "user",
		);

		if (hasUnsavedWork) {
			const confirmed = await ctx.ui.confirm(
				"Switch session?",
				"You have messages in the current session. Switch anyway?",
			);

			if (!confirmed) {
				ctx.ui.notify("Switch cancelled", "info");
				return { cancel: true };
			}
		}
	});

	pi.on("session_before_fork", async (event, ctx) => {
		if (!ctx.hasUI) return;

		const choice = await ctx.ui.select(`Fork from entry ${event.entryId.slice(0, 8)}?`, [
			"Yes, create fork",
			"No, stay in current session",
		]);

		if (choice !== "Yes, create fork") {
			ctx.ui.notify("Fork cancelled", "info");
			return { cancel: true };
		}
	});
}

// Adapted from custom-footer.ts.
function customFooter(truncate: typeof truncateToWidth, measureWidth: typeof visibleWidth) {
	return (pi: ExtensionAPI) => {
		let enabled = false;

		pi.registerCommand("footer", {
			description: "Toggle custom footer",
			handler: async (args, ctx) => {
				enabled = !enabled;

				if (enabled) {
					ctx.ui.setFooter((tui, theme, footerData) => {
						const unsub = footerData.onBranchChange(() => tui.requestRender());

						return {
							dispose: unsub,
							invalidate() {
								tui.requestRender();
							},
							render(width: number): string[] {
								// Compute tokens from ctx (already accessible to extensions)
								let input = 0,
									output = 0,
									cost = 0;
								for (const e of ctx.sessionManager.getBranch()) {
									if (e.type === "message" && e.message.role === "assistant") {
										const m = e.message;
										input += m.usage.input;
										output += m.usage.output;
										cost += m.usage.cost.total;
									}
								}

								// Get git branch (not otherwise accessible)
								const branch = footerData.getGitBranch();
								const fmt = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);

								const left = theme.fg("dim", `↑${fmt(input)} ↓${fmt(output)} $${cost.toFixed(3)}`);
								const branchStr = branch ? ` (${branch})` : "";
								const right = theme.fg("dim", `${ctx.model?.id || "no-model"}${branchStr}`);

								const pad = " ".repeat(Math.max(1, width - measureWidth(left) - measureWidth(right)));
								return [truncate(left + pad + right, width)];
							},
						};
					});
					ctx.ui.notify("Custom footer enabled", "info");
				} else {
					ctx.ui.setFooter(undefined);
					ctx.ui.notify("Default footer restored", "info");
				}
			},
		});
	};
}

// Adapted from widget-placement.ts.
function widgetPlacementExtension(pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget("widget-above", ["Above editor widget"]);
		ctx.ui.setWidget("widget-below", ["Below editor widget"], { placement: "belowEditor" });
	});
}

test("Pi example factories satisfy the extension API contract", () => {
	expectTypeOf<ReturnType<typeof structuredOutput>>().toExtend<ExtensionFactory>();
	expectTypeOf<typeof timedConfirm>().toExtend<ExtensionFactory>();
	expectTypeOf<ReturnType<typeof permissionGate>>().toExtend<ExtensionFactory>();
	expectTypeOf<ReturnType<typeof customProvider>>().toExtend<ExtensionFactory>();
	expectTypeOf<ReturnType<typeof modalEditor>>().toExtend<ExtensionFactory>();
	expectTypeOf<ReturnType<typeof messageRenderer>>().toExtend<ExtensionFactory>();
	expectTypeOf<typeof confirmDestructive>().toExtend<ExtensionFactory>();
	expectTypeOf<ReturnType<typeof customFooter>>().toExtend<ExtensionFactory>();
	expectTypeOf<typeof widgetPlacementExtension>().toExtend<ExtensionFactory>();
});

test("Pi transcript messages extend the upstream AgentMessage union", () => {
	expectTypeOf<Extract<AgentMessage, { role: "custom" }>>().toEqualTypeOf<CustomMessage>();
	expectTypeOf<Extract<AgentMessage, { role: "bashExecution" }>>().toEqualTypeOf<BashExecutionMessage>();
	expectTypeOf<Extract<AgentMessage, { role: "branchSummary" }>>().toEqualTypeOf<BranchSummaryMessage>();
	expectTypeOf<Extract<AgentMessage, { role: "compactionSummary" }>>().toEqualTypeOf<CompactionSummaryMessage>();
});

test("Pi app keybinding names are recognized by the TUI fork", () => {
	expectTypeOf<AppKeybinding>().toExtend<Keybinding>();
});

test("models the optional result used by pi's questionnaire custom component", () => {
	interface QuestionnaireResult {
		cancelled: boolean;
		answers: { id: string; label: string }[];
	}
	const dialog = (ui: ExtensionUIContext) => ui.custom<QuestionnaireResult>;
	expectTypeOf<ReturnType<ReturnType<typeof dialog>>>().toEqualTypeOf<Promise<QuestionnaireResult | undefined>>();
});
