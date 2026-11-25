import type { Terminal, TuiMode } from "@better-pi/tui";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { RuntimeEvent } from "../../core/index.ts";
import type { HookDeclaration, HookLoadDiagnostic } from "../../hooks/index.ts";
import type { SignalSource } from "../../process/index.ts";
import type { Theme, TrustChoice } from "../../ui/index.ts";

export type InteractiveTrustOptions = {
	decision: "trusted" | "untrusted" | "undecided";
	apply(choice: TrustChoice, signal: AbortSignal): void | Promise<void>;
};

export interface InteractiveModeOptions {
	terminal?: Terminal;
	tuiMode?: TuiMode;
	/** The CLI can delay SessionStart until the renderer and trust gate are mounted. */
	initializeRuntime?: boolean;
	trust?: InteractiveTrustOptions;
	themes?: () => readonly Theme[];
	themePaths?: readonly string[] | ((cwd: string) => readonly string[]);
	agentDir?: string;
	hooks?: () => readonly HookDeclaration[];
	hookDiagnostics?: readonly HookLoadDiagnostic[] | (() => readonly HookLoadDiagnostic[]);
	startupEvents?: readonly RuntimeEvent[];
	keybindingsPath?: string;
	readKeybindings?: () => unknown;
	openBrowser?: (url: string) => Promise<boolean>;
	copyText?: (text: string) => Promise<void>;
	pasteImage?: () => Promise<ImageContent | undefined>;
	workspaceInFooter?: boolean;
	initialMessage?: string;
	initialImages?: ImageContent[];
	messages?: readonly string[];
	signal?: AbortSignal;
	signals?: SignalSource;
	onSignalHandoff?: () => void;
	platform?: NodeJS.Platform;
	reportError?: (error: unknown) => void;
	stderr?: Pick<NodeJS.WritableStream, "write">;
}

export { InteractiveApp, runInteractiveMode } from "./app.ts";
