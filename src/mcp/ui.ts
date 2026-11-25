import { readOptionalFile } from "../config/index.ts";
import type { ExtensionContext, McpExposure } from "../extensions/index.ts";
import type { McpServerConfigPatch, McpServerEntry } from "./config.ts";
import { getMcpToolExposure } from "./exposure.ts";
import type { McpSignInPrompt } from "./oauth.ts";
import type { McpServerConnection } from "./runtime.ts";

export interface McpManager {
	connections(): McpServerConnection[];
	notices(): string[];
	logPath: string;
	projectOverride(entry: McpServerEntry): boolean;
	update(entry: McpServerEntry, patch: McpServerConfigPatch, local?: boolean): Promise<void>;
	reconnect(connection: McpServerConnection): Promise<void>;
	subscribe(listener: () => void): () => void;
}

export interface McpMenu {
	title: string;
	description?: string;
	items: { id: string; label: string }[];
}

export type McpMenuView = (
	context: ExtensionContext,
	read: () => McpMenu,
	subscribe: McpManager["subscribe"],
) => Promise<string | undefined>;

type Login = (
	context: ExtensionContext,
	name: string,
	run: (prompt: McpSignInPrompt, signal: AbortSignal) => Promise<void>,
) => Promise<void>;

export function describeServer(connection: McpServerConnection): string {
	const { entry, state, tools, omitted, shortened, stderr, error, notice } = connection;
	return [
		`${entry.name} · ${state} · ${entry.config.exposure ?? "codemode"}`,
		`${entry.scope} · ${entry.source}`,
		entry.override && `Override ${entry.override}`,
		`${tools.size} tools${omitted ? " · Additional tools omitted after 128" : ""}`,
		shortened > 0 && `${shortened} descriptions limited to 1024 characters`,
		notice,
		error,
		stderr && `Recent stderr\n${stderr}`,
	]
		.filter(Boolean)
		.join("\n");
}

const EXPOSURES: McpExposure[] = ["codemode", "deferred", "direct", "hidden"];

export async function showMcpManager(
	manager: McpManager,
	context: ExtensionContext,
	args: string,
	login?: Login,
	view?: McpMenuView,
): Promise<void> {
	const { ui } = context;
	const [action, name] = args.trim().split(/\s+/);
	const rows = () => manager.connections();
	const select = async (read: () => McpMenu) => {
		if (view && context.mode === "tui") return view(context, read, manager.subscribe);
		const menu = read();
		const choice = await ui.select(
			[menu.title, menu.description].filter(Boolean).join("\n"),
			menu.items.map(({ label }) => label),
		);
		return menu.items.find(({ label }) => label === choice)?.id;
	};
	const message = (title: string, description: string) =>
		select(() => ({ title, description, items: [{ id: "back", label: "Back" }] }));
	const status = () =>
		[...manager.notices(), ...rows().map(describeServer)].join("\n\n") || "No MCP servers configured";
	if (action === "status" || action === "list" || !context.hasUI) {
		if (context.hasUI) await message("MCP status", status());
		else ui.notify(status(), "info");
		return;
	}
	if (action === "logs") {
		const log = (await readOptionalFile(manager.logPath))?.split("\n").slice(-40).join("\n").trim();
		await message(`MCP logs · ${manager.logPath}`, log || "No log messages");
		return;
	}
	const chosen = name ?? (action || undefined);
	let selected = chosen ? rows().find(({ entry }) => entry.name === chosen) : undefined;
	if (chosen && !selected) {
		ui.notify(`Unknown MCP server "${chosen}"`, "warning");
		return;
	}
	if (selected && name && ["login", "logout", "reconnect"].includes(action ?? "")) {
		try {
			if (action === "login") {
				if (!login) throw new Error("MCP login is unavailable in this interface");
				const connection = selected;
				await login(context, connection.entry.name, (prompt, signal) => connection.signIn(prompt, signal));
			} else if (action === "logout") {
				if (!(await ui.confirm("Sign out", `Remove stored MCP credentials for ${selected.entry.name}?`))) return;
				await selected.signOut();
			}
			await manager.reconnect(selected);
		} catch (error) {
			ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
		return;
	}
	while (true) {
		if (!selected) {
			const label = await select(() => ({
				title: "MCP servers",
				description: manager.notices().join("\n") || undefined,
				items: [
					...rows().map((server) => ({
						id: `server:${server.entry.name}`,
						label: `${server.entry.name} · ${server.state} · ${server.entry.config.exposure ?? "codemode"}`,
					})),
					{ id: "status", label: "Status" },
					{ id: "logs", label: "Logs" },
				],
			}));
			if (!label) return;
			if (label === "status") {
				await message("MCP status", status());
				continue;
			}
			if (label === "logs") {
				await showMcpManager(manager, context, "logs", login, view);
				continue;
			}
			selected = rows().find(({ entry }) => label === `server:${entry.name}`);
			if (!selected) return;
		}
		const connection = selected;
		const { entry } = connection;
		const enabled = entry.config.enabled !== false;
		const toggle = enabled ? "Disable" : "Enable";
		const local = `${toggle} in this project`;
		const selection = await select(() => {
			const options = [
				"Tools",
				"Exposure",
				toggle,
				...(manager.projectOverride(entry) ? [local] : []),
				...(enabled ? ["Reconnect"] : []),
				...(enabled && connection.oauthUrl && login ? [connection.state === "connected" ? "Sign out" : "Sign in"] : []),
			];
			return {
				title: `MCP server ${entry.name}`,
				description: describeServer(connection),
				items: options.map((label) => ({ id: label, label })),
			};
		});
		selected = undefined;
		try {
			switch (selection) {
				case "Tools": {
					const labels = [...connection.tools.values()].map((tool) => {
						const description = typeof tool.description === "string" ? tool.description.trim().slice(0, 1024) : "";
						return `${tool.name} [${getMcpToolExposure(entry.config, tool.name)}]${description ? ` · ${description}` : ""}`;
					});
					await ui.select(`Tools of ${entry.name}`, labels.length ? labels : ["No available tools"]);
					break;
				}
				case "Exposure": {
					const exposure = await ui.select("MCP tool exposure", EXPOSURES);
					const chosen = EXPOSURES.find((value) => value === exposure);
					if (chosen) await manager.update(entry, { exposure: chosen });
					break;
				}
				case "Reconnect":
					await manager.reconnect(connection);
					break;
				case "Sign in":
					await login?.(context, entry.name, (prompt, signal) => connection.signIn(prompt, signal));
					await manager.reconnect(connection);
					break;
				case "Sign out":
					if (await ui.confirm("Sign out", `Remove stored MCP credentials for ${entry.name}?`)) {
						await connection.signOut();
						await manager.reconnect(connection);
					}
					break;
				case toggle:
				case local:
					await manager.update(entry, { enabled: !enabled }, selection === local);
					break;
				default:
					if (chosen) return;
					continue;
			}
		} catch (error) {
			ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
		if (chosen) return;
	}
}
