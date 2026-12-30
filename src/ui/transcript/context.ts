import type { RgbColor } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import type { FrameTime } from "../status/scheduler.ts";
import type { RowFitStats } from "../text/layout.ts";
import type { KeybindingHints } from "../types.ts";

/** Display texts of the keys that hints name, as the key bindings format them. */
export interface ChatKeys {
	/** `app.tools.expand`, `ctrl+o` by default. */
	readonly expand: string;
	/** `app.interrupt`, `escape` by default. */
	readonly interrupt: string;
	/** `tui.select.cancel`, `escape/ctrl+c` by default. */
	readonly selectCancel: string;
}

export const DEFAULT_CHAT_KEYS: ChatKeys = { expand: "ctrl+o", interrupt: "escape", selectCancel: "escape/ctrl+c" };

/** The hint keys from the host's key bindings. */
export function chatKeysFrom(hints: KeybindingHints): ChatKeys {
	return {
		expand: hints.keyText("app.tools.expand"),
		interrupt: hints.keyText("app.interrupt"),
		selectCancel: hints.keyText("tui.select.cancel"),
	};
}

/** Facts about the session and terminal that the transcript shows; passed in, never looked up. */
export interface ChatEnvironment {
	/** The `outputPad` setting (default 1). */
	readonly outputPad: number;
	/** Working directory of the session, for resolving tool paths. */
	readonly cwd: string;
	/** Home directory, for `~` shortening of paths; absent when unknown. */
	readonly homeDir?: string;
	/** Whether the terminal supports OSC 8 hyperlinks. */
	readonly hyperlinks: boolean;
	/** Whether images in tool results are drawn (the terminal supports an image protocol and the setting is on). */
	readonly showImages: boolean;
	readonly showLinkUrls?: boolean;
	/** Maximum image width in cells. */
	readonly imageWidthCells: number;
	/** Default `bash` timeout in seconds shown in `[E / T]`; absent when commands have no default timeout. */
	readonly defaultBashTimeoutSeconds?: number;
	/** The terminal's reported background, which a shimmering indicator fades toward; absent until it answers. */
	readonly terminalBackground?: RgbColor;
}

/** Everything one render of a transcript element depends on. */
export interface RenderContext {
	readonly theme: Theme;
	readonly width: number;
	readonly rowFitStats: RowFitStats;
	readonly expanded: boolean;
	readonly hideThinking: boolean;
	readonly hiddenThinkingLabel?: string;
	readonly frame: FrameTime;
	readonly keys: ChatKeys;
	/** Handed to extension renderers (`keyText`, `keyHint`). */
	readonly hints: KeybindingHints;
	readonly env: ChatEnvironment;
	/** Reports an extension renderer that failed; the element shows a failure line in its place. */
	readonly reportError: (source: string, error: unknown) => void;
}
