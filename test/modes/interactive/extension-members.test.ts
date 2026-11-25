import { fauxAssistantMessage, fauxThinking } from "@earendil-works/pi-ai";
import { Editor, type OverlayHandle, Text } from "@notagent-lite/tui";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../../src/extensions/index.ts";
import { createBuiltinTheme } from "../../../src/ui/index.ts";
import { deferred, fixture } from "../../core/fixture.ts";
import { start } from "./harness.ts";

let stop: AbortController | undefined;
let closed: Promise<number> | undefined;
afterEach(async () => {
	stop?.abort();
	await closed;
	stop = undefined;
	closed = undefined;
});

type Handler = (ui: ExtensionUIContext, args: string) => void | Promise<void>;

async function surface(
	handler: Handler,
	extra: NonNullable<Parameters<typeof fixture>[1]> = {},
	blocking = false,
	mode: Parameters<typeof start>[1] = {},
) {
	const release = deferred();
	const answer = blocking
		? async () => {
				await release.promise;
				return fauxAssistantMessage("Work finished");
			}
		: fauxAssistantMessage("Work finished");
	const { runtime } = await fixture([answer], {
		...extra,
		extensions: [
			...(extra.extensions ?? []),
			(pi) => pi.registerCommand("surface", { handler: async (args, ctx) => handler(ctx.ui, args) }),
		],
	});
	stop = new AbortController();
	const app = await start(runtime, { signal: stop.signal, ...mode });
	closed = app.closed;
	if (blocking) {
		app.terminal.enter("Start work");
		await app.see("Working...");
	}
	return { ...app, runtime, release: release.resolve };
}

it("select returns an option and supports dismissal", async () => {
	const commands = await surface(async (ui) =>
		ui.notify((await ui.select("Pick one", ["first", "second"])) ?? "Dismissed"),
	);
	commands.terminal.enter("/surface");
	await commands.see("Pick one");
	commands.terminal.key("\x1b[B");
	commands.terminal.key("\r");
	await commands.see("second");
	commands.terminal.enter("/surface");
	await commands.see("Pick one");
	commands.terminal.key("\x1b");
	await commands.see("Dismissed");
	await commands.quit();
});

it("confirm returns false for a declined permission", async () => {
	const commands = await surface(async (ui) =>
		ui.notify(`Declined=${!(await ui.confirm("Confirm title", "Confirm description"))}`),
	);
	commands.terminal.enter("/surface");
	await commands.see("Confirm description");
	expect(commands.terminal.statuses.at(-1)).toMatchObject({ state: "blocked", kind: "permission" });
	commands.terminal.key("\x1b[B");
	commands.terminal.key("\r");
	await commands.see("Declined=true");
	await commands.quit();
});

it("input returns typed text and removes an aborted prompt", async () => {
	const cancellation = new AbortController();
	const commands = await surface(async (ui, args) => {
		const value = await ui.input("Input title", "placeholder", args ? { signal: cancellation.signal } : {});
		ui.notify(value ?? "Input aborted");
	});
	commands.terminal.enter("/surface");
	await commands.see("placeholder");
	commands.terminal.enter("Recorded input");
	await commands.see("Recorded input");
	commands.terminal.enter("/surface abort");
	await commands.see("Input title");
	cancellation.abort();
	await commands.see("Input aborted");
	await commands.quit();
});

it("notify displays the requested severity", async () => {
	const commands = await surface((ui) => ui.notify("Test diagnostic", "warning"));
	commands.terminal.enter("/surface");
	await commands.see("Warning: Test diagnostic");
	await commands.quit();
});

it("onTerminalInput transforms, consumes and disposes a raw listener", async () => {
	const commands = await surface(async (ui) => {
		const dispose = ui.onTerminalInput((data) =>
			data === "x" ? { data: "y" } : data === "z" ? { consume: true } : undefined,
		);
		const value = await ui.input("Input transformation");
		dispose();
		ui.notify(`Transformed value ${value}`);
	});
	commands.terminal.enter("/surface");
	await commands.see("Input transformation");
	commands.terminal.key("x");
	commands.terminal.key("z");
	commands.terminal.key("\r");
	await commands.see("Transformed value y");
	commands.terminal.key("x");
	await commands.see("❯ x");
	await commands.quit();
});

it("setStatus replaces and clears a keyed footer status", async () => {
	const commands = await surface((ui, args) => ui.setStatus("status", args || undefined));
	commands.terminal.enter("/surface first status");
	await commands.see("first status");
	commands.terminal.enter("/surface second status");
	await commands.see("second status");
	expect(commands.screen()).not.toContain("first status");
	commands.terminal.enter("/surface");
	await vi.waitFor(() => expect(commands.screen()).not.toContain("second status"));
	await commands.quit();
});

it("setWorkingMessage updates and restores the working row while streaming", async () => {
	const commands = await surface((ui, args) => ui.setWorkingMessage(args || undefined), {}, true);
	commands.terminal.enter("/surface Building answer");
	await commands.see("Building answer");
	commands.terminal.enter("/surface");
	await commands.see("Working...");
	commands.release();
	await commands.see("Work finished");
	await commands.quit();
});

it("setWorkingVisible hides and restores the working row while streaming", async () => {
	const commands = await surface((ui, args) => ui.setWorkingVisible(args === "show"), {}, true);
	commands.terminal.enter("/surface hide");
	await vi.waitFor(() => expect(commands.screen()).not.toContain("Working..."));
	commands.terminal.enter("/surface show");
	await commands.see("Working...");
	commands.release();
	await commands.see("Work finished");
	await commands.quit();
});

it("setWorkingIndicator shows a static frame, accepts empty frames and restores the default", async () => {
	const commands = await surface(
		(ui, args) =>
			ui.setWorkingIndicator(args === "static" ? { frames: ["STATIC"] } : args === "hide" ? { frames: [] } : undefined),
		{},
		true,
	);
	commands.terminal.enter("/surface static");
	await commands.see("STATIC Working...");
	commands.terminal.enter("/surface hide");
	await vi.waitFor(() => expect(commands.screen()).not.toContain("Working..."));
	commands.terminal.enter("/surface");
	await commands.see("* Working...");
	commands.release();
	await commands.see("Work finished");
	await commands.quit();
});

it("setHiddenThinkingLabel updates and resets collapsed assistant headings", async () => {
	const commands = await surface((ui, args) => ui.setHiddenThinkingLabel(args || undefined));
	await commands.runtime.sendCustomMessage({ customType: "fixture", content: "context", display: false });
	await commands.runtime.sessionManager.appendMessage(fauxAssistantMessage([fauxThinking("private reasoning")]));
	// A generation reload replays this finalized thought through the regular transcript path.
	commands.terminal.enter("/reload");
	await commands.see("Configuration and resources reloaded.");
	await commands.see("Thought");
	commands.terminal.enter("/surface Planning");
	await commands.see("Planning");
	expect(commands.screen()).not.toContain("private reasoning");
	commands.terminal.enter("/surface");
	await commands.see("Thought");
	await commands.quit();
});

it("setWidget places and disposes replacement components", async () => {
	const dispose = vi.fn();
	const commands = await surface((ui, args) => {
		if (args === "clear") ui.setWidget("key", undefined);
		else
			ui.setWidget("key", () => Object.assign(new Text("Below editor widget"), { dispose }), {
				placement: "belowEditor",
			});
	});
	commands.terminal.enter("/surface");
	await commands.see(/❯[\s\S]+Below editor widget/);
	commands.terminal.enter("/surface clear");
	await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
	expect(commands.screen()).not.toContain("Below editor widget");
	await commands.quit();
});

it("setFooter supplies live status data and restores the built-in footer", async () => {
	const commands = await surface((ui, args) => {
		if (args === "clear") ui.setFooter(undefined);
		else {
			ui.setStatus("footer-key", "live status");
			ui.setFooter(
				(tui, theme, data) =>
					new Text(theme.fg("text", `Custom ${tui.mode} footer ${data.getExtensionStatuses().get("footer-key")}`)),
			);
		}
	});
	commands.terminal.enter("/surface");
	await commands.see("Custom regular footer live status");
	commands.terminal.enter("/surface clear");
	await commands.see("faux-1");
	expect(commands.screen()).not.toContain("Custom regular footer");
	await commands.quit();
});

it("setHeader replaces and restores the startup header", async () => {
	const commands = await surface((ui, args) =>
		ui.setHeader(args ? undefined : () => new Text("Custom workspace header")),
	);
	commands.terminal.enter("/surface");
	await commands.see("Custom workspace header");
	expect(commands.screen()).not.toContain("Welcome to notagent-lite");
	commands.terminal.enter("/surface reset");
	await commands.see("Welcome to notagent-lite");
	await commands.quit();
});

it("setTitle routes a sanitized title through the terminal", async () => {
	const commands = await surface((ui) => ui.setTitle("Custom\nTitle"));
	commands.terminal.enter("/surface");
	await vi.waitFor(() => expect(commands.terminal.output).toContain("title Custom Title"));
	await commands.quit();
});

it("custom updates explicit overlay geometry and returns its result", async () => {
	const commands = await surface(
		async (ui) => {
			let width = 20;
			let handle: OverlayHandle | undefined;
			const value = await ui.custom<number>(
				(tui, theme, keys, done) => ({
					render: (columns) => new Text(theme.fg("text", `Overlay width ${columns}`)).render(columns),
					invalidate: () => tui.requestRender(),
					handleInput(data) {
						if (keys.matches(data, "tui.select.confirm")) done(handle?.getBounds()?.width ?? 0);
						else {
							width = 36;
							tui.requestRender();
						}
					},
				}),
				{
					overlay: true,
					overlayOptions: () => ({ width }),
					onHandle: (value) => {
						handle = value;
					},
				},
			);
			ui.notify(`Overlay result ${value}`);
		},
		{ settings: { tuiMode: "fullscreen" } },
	);
	commands.terminal.enter("/surface");
	await commands.see("Overlay width 20");
	commands.terminal.key("w");
	await commands.see("Overlay width 36");
	commands.terminal.key("\r");
	await commands.see("Overlay result 36");
	await commands.quit();
});

it("pasteToEditor uses bracketed paste and preserves multiline text", async () => {
	const commands = await surface((ui) => ui.pasteToEditor("pasted first\npasted second"));
	commands.terminal.enter("/surface");
	await commands.see(/❯ pasted first[\s\S]+pasted second/);
	commands.terminal.key("\x03");
	await commands.quit();
});

it("setEditorText replaces the draft and requests a redraw", async () => {
	const commands = await surface((ui) => ui.setEditorText("Replacement draft"));
	commands.terminal.enter("/surface");
	await commands.see("❯ Replacement draft");
	await commands.quit();
});

it("getEditorText returns expanded editor text", async () => {
	const commands = await surface((ui) => {
		const text = "expanded line\n".repeat(30);
		ui.pasteToEditor(text);
		expect(ui.getEditorText()).toContain("expanded line\nexpanded line");
		ui.setEditorText("");
		ui.notify("Expanded text checked");
	});
	commands.terminal.enter("/surface");
	await commands.see("Expanded text checked");
	await commands.quit();
});

it("editor opens a multiline dialog with its prefill", async () => {
	const commands = await surface(async (ui) =>
		ui.notify(`Multiline returned ${await ui.editor("Edit multiline", "prefilled body")}`),
	);
	commands.terminal.enter("/surface");
	await commands.see("prefilled body");
	commands.terminal.key("\r");
	await commands.see("Multiline returned prefilled body");
	await commands.quit();
});

it("addAutocompleteProvider composes provider factories in insertion order", async () => {
	const ordered: string[] = [];
	const commands = await surface((ui) => {
		ui.addAutocompleteProvider((current) => {
			ordered.push("first");
			return current;
		});
		ui.addAutocompleteProvider((current) => {
			ordered.push("second");
			return current;
		});
		ui.notify("Provider factories applied");
	});
	commands.terminal.enter("/surface");
	await commands.see("Provider factories applied");
	expect(ordered.slice(-2)).toEqual(["first", "second"]);
	await commands.quit();
});

it("setEditorComponent preserves app controls and extension shortcuts on a foreign editor", async () => {
	const commands = await surface(
		(ui, args) => ui.setEditorComponent(args ? undefined : (tui, theme) => new Editor(tui, theme)),
		{
			extensions: [
				(pi) => pi.registerShortcut("ctrl+shift+x", { handler: (ctx) => ctx.ui.notify("Foreign editor shortcut") }),
			],
		},
		true,
		{ pasteImage: async () => ({ type: "image", mimeType: "image/png", data: "foreign-editor-image" }) },
	);
	commands.terminal.enter("/surface");
	await vi.waitFor(() => expect(commands.screen()).not.toMatch(/❯\s*\n─/));
	commands.terminal.key("\x1b[120;6u");
	await commands.see("Foreign editor shortcut");
	commands.terminal.key("\x0f");
	await commands.see("Tool output: expanded");
	commands.terminal.key("Foreign follow-up");
	commands.terminal.key("\x1b\r");
	await commands.see("Follow-up: Foreign follow-up");
	commands.terminal.key("\x1b[1;3A");
	await vi.waitFor(() => expect(commands.runtime.pendingMessageCount).toBe(0));
	commands.terminal.key("\x03");
	commands.terminal.key("\x16");
	await commands.see("Image attached");
	commands.terminal.key("\x1b");
	commands.release();
	await vi.waitFor(() => expect(commands.runtime.isIdle).toBe(true));
	commands.terminal.enter("/surface reset");
	await commands.see(/❯\s*\n─/);
	await commands.quit();
});

it("getEditorComponent returns the installed factory and clears it on restore", async () => {
	const commands = await surface((ui) => {
		ui.setEditorComponent((tui, theme) => new Editor(tui, theme));
		expect(ui.getEditorComponent()).toBeTypeOf("function");
		ui.setEditorComponent(undefined);
		expect(ui.getEditorComponent()).toBeUndefined();
		ui.notify("Editor factory restored");
	});
	commands.terminal.enter("/surface");
	await commands.see("Editor factory restored");
	await commands.quit();
});

it("theme reflects an extension theme switch", async () => {
	const commands = await surface((ui) => {
		ui.setTheme("light");
		expect(ui.theme.name).toBe("light");
		ui.notify("Theme getter updated");
	});
	commands.terminal.enter("/surface");
	await commands.see("Theme getter updated");
	await commands.quit();
});

it("getAllThemes lists named themes", async () => {
	const commands = await surface((ui) => {
		expect(ui.getAllThemes().map(({ name }) => name)).toEqual(expect.arrayContaining(["dark", "light"]));
		ui.notify("Listed themes checked");
	});
	commands.terminal.enter("/surface");
	await commands.see("Listed themes checked");
	await commands.quit();
});

it("getTheme looks up a theme without switching", async () => {
	const commands = await surface((ui) => {
		const original = ui.theme;
		expect(ui.getTheme("light")?.name).toBe("light");
		expect(ui.getTheme("unknown theme")).toBeUndefined();
		expect(ui.theme).toBe(original);
		ui.notify("Theme lookup checked");
	});
	commands.terminal.enter("/surface");
	await commands.see("Theme lookup checked");
	await commands.quit();
});

it("setTheme accepts a theme instance and named themes update settings", async () => {
	const commands = await surface((ui) => {
		expect(ui.setTheme(createBuiltinTheme("dark", "truecolor")).success).toBe(true);
		expect(ui.setTheme("light").success).toBe(true);
		ui.notify("Theme set successfully");
	});
	commands.terminal.enter("/surface");
	await commands.see("Theme set successfully");
	expect(commands.runtime.settingsManager.getThemeSetting()).toBe("light");
	await commands.quit();
});

it("getToolsExpanded returns current expansion state", async () => {
	const commands = await surface((ui) => {
		ui.notify(`Expanded=${ui.getToolsExpanded()}`);
	});
	commands.terminal.enter("/surface");
	await commands.see("Expanded=false");
	commands.terminal.key("\x0f");
	commands.terminal.enter("/surface");
	await commands.see("Expanded=true");
	await commands.quit();
});

it("setToolsExpanded updates expansion for following key actions", async () => {
	const commands = await surface((ui) => ui.setToolsExpanded(true));
	commands.terminal.enter("/surface");
	await vi.waitFor(() => expect(commands.runtime.isIdle).toBe(true));
	commands.terminal.key("\x0f");
	await commands.see("Tool output: collapsed");
	await commands.quit();
});
