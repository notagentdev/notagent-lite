import { Text } from "@notagent-lite/tui";
import { Theme } from "../../config/index.ts";
import type { ExtensionContext, ToolRenderers } from "../../extensions/index.ts";
import type { McpExtensionOptions, McpMenu, McpMenuView, McpSignInPrompt } from "../../mcp/index.ts";
import { openBrowser } from "../../process/index.ts";
import { AppKeybindingsManager } from "../keybindings.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { framedRows, hintRows, keyHint, titleRows } from "./dialog-kit.ts";
import { LoginDialog } from "./login-dialog.ts";
import { ScrollList } from "./scroll-list.ts";

export const mcpToolRenderer: NonNullable<McpExtensionOptions["toolRenderer"]> = (
	name,
	next,
	label,
): ToolRenderers | undefined => {
	const custom = next();
	if (custom || !name.startsWith("mcp__")) return custom;
	return {
		renderCall(args, theme, context) {
			const title = label ?? name.replace(/^mcp__/, "").replace("__", "/");
			const serialized = JSON.stringify(args) ?? "";
			return new Text(
				theme.fg("toolTitle", sanitizeLine(title)) +
					(serialized === "{}"
						? ""
						: theme.fg("muted", ` ${sanitizeLine(context.expanded ? serialized : serialized.slice(0, 160))}`)),
				0,
				0,
			);
		},
	};
};

export async function showMcpLogin(
	context: ExtensionContext,
	name: string,
	run: (prompt: McpSignInPrompt, signal: AbortSignal) => Promise<void>,
): Promise<void> {
	if (context.mode !== "tui") throw new Error("MCP OAuth login requires the interactive terminal");
	let dialog: LoginDialog | undefined;
	let flow: Promise<void> | undefined;
	try {
		await context.ui.custom<void>((tui, theme, keybindings, done) => {
			if (!(theme instanceof Theme) || !(keybindings instanceof AppKeybindingsManager)) {
				throw new Error("The terminal did not supply MCP login dialog styling");
			}
			const login = new LoginDialog(
				{ theme, keybindings },
				{
					providerName: name,
					hyperlinks: true,
					openBrowser,
					onCancel: done,
					onChange: () => tui.requestRender(),
				},
			);
			dialog = login;
			flow = Promise.resolve().then(() =>
				run(
					{
						showAuthorizationUrl: (url) => login.showAuth(url.href),
						promptForRedirectUrl: (signal) =>
							login.requestInput("Paste the browser redirect URL if the callback cannot reach this terminal.", {
								signal,
								secret: true,
							}),
					},
					AbortSignal.any([login.signal, AbortSignal.timeout(300_000)]),
				),
			);
			void flow.then(done, done);
			return login;
		});
	} finally {
		dialog?.cancel();
	}
	await flow;
}

export const showMcpMenu: McpMenuView = (context, read, subscribe) =>
	context.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
		if (!(theme instanceof Theme) || !(keybindings instanceof AppKeybindingsManager)) {
			throw new Error("The terminal did not supply MCP manager styling");
		}
		const dialog = { theme, keybindings };
		const list = new ScrollList<McpMenu["items"][number]>(
			({ label }, selected) =>
				theme.fg(selected ? "accent" : "text", `${selected ? " → " : "   "}${sanitizeLine(label)}`),
			12,
		);
		let menu = read();
		list.setItems(menu.items);
		const dispose = subscribe(() => {
			const selected = list.selectedItem()?.id;
			menu = read();
			list.setItems(menu.items, (item) => item.id === selected);
			tui.requestRender();
		});
		return {
			dispose,
			invalidate() {
				menu = read();
			},
			handleInput(data) {
				if (keybindings.matches(data, "tui.select.confirm")) done(list.selectedItem()?.id);
				else if (keybindings.matches(data, "tui.select.cancel")) done(undefined);
				else if (list.handleNavigation(dialog, data)) tui.requestRender();
			},
			render(width) {
				return framedRows(dialog, width, [
					...titleRows(dialog, menu.title, width),
					...(menu.description
						? textRows(theme.fg("muted", sanitizeText(menu.description)), 1, width).slice(0, 16)
						: []),
					blankRow(width),
					...list.render(dialog, width, "No MCP servers configured"),
					blankRow(width),
					...hintRows(
						[keyHint(dialog, "tui.select.confirm", "select"), keyHint(dialog, "tui.select.cancel", "back")],
						width,
					),
				]);
			},
		};
	});
