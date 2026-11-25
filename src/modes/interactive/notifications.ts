import { stripTerminalSequences } from "@notagent-lite/tui";
import type { NotificationSettings } from "../../config/index.ts";

function terminalIdentity(env: NodeJS.ProcessEnv): string {
	const program = env.TERM_PROGRAM?.trim()
		.toLowerCase()
		.replace(/[ ._-]/g, "");
	if (program && program !== "tmux") return program;
	if (env.GHOSTTY_RESOURCES_DIR) return "ghostty";
	if (env.WEZTERM_VERSION !== undefined) return "wezterm";
	if ([env.ITERM_SESSION_ID, env.ITERM_PROFILE, env.ITERM_PROFILE_NAME].some((value) => value !== undefined))
		return "iterm";
	if (env.KITTY_WINDOW_ID !== undefined || env.TERM?.includes("kitty")) return "kitty";
	if (
		env.ALACRITTY_SOCKET !== undefined ||
		env.TERM === "alacritty" ||
		[env.KONSOLE_VERSION, env.GNOME_TERMINAL_SCREEN, env.VTE_VERSION, env.WT_SESSION].some(
			(value) => value !== undefined,
		)
	)
		return "";
	if (env.TERM === "xterm-ghostty") return "ghostty";
	if (env.TERM === "wezterm" || env.TERM === "wezterm-mux") return "wezterm";
	return "";
}

function singleLine(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim();
}

function truncateUtf8(text: string, limit: number): string {
	if (Buffer.byteLength(text) <= limit) return text;
	let bytes = Buffer.byteLength("…");
	let end = 0;
	for (const character of text) {
		bytes += Buffer.byteLength(character);
		if (bytes > limit) break;
		end += character.length;
	}
	return `${text.slice(0, end)}…`;
}

export function notificationSequence(
	method: NotificationSettings["method"],
	message: string,
	env: NodeJS.ProcessEnv,
): string {
	const terminal = terminalIdentity(env);
	const osc9 = ["ghostty", "iterm", "iterm2", "itermapp", "kitty", "warp", "warpterminal", "wezterm"].includes(
		terminal,
	);
	const selected = method === "auto" ? (osc9 ? "osc9" : "bel") : method;
	if (selected === "bel") return "\x07";
	let body = singleLine(message);
	if (selected === "osc777") body = body.replaceAll(";", "；");
	if (terminal === "ghostty") body = truncateUtf8(body, 255);
	const sequence = selected === "osc9" ? `\x1b]9;${body}\x07` : `\x1b]777;notify;notagent-lite;${body}\x1b\\`;
	if (env.TMUX || env.TMUX_PANE) return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
	return sequence;
}

export function completionMessage(text: string): string {
	const preview = singleLine(text);
	if (!preview) return "Agent turn complete";
	let count = 0;
	let cutoff = 0;
	for (const { index } of new Intl.Segmenter().segment(preview)) {
		if (count === 197) cutoff = index;
		if (count++ === 200) return `${preview.slice(0, cutoff)}...`;
	}
	return preview;
}
