import type { ImageContent } from "@earendil-works/pi-ai";
import type { Terminal, TuiMode } from "@notagent-lite/tui";
import type { ProjectTrustContext } from "../../config/index.ts";
import type { RuntimeEvent } from "../../core/index.ts";
import type { HookDeclaration, HookLoadDiagnostic } from "../../hooks/index.ts";
import type { SignalSource } from "../../process/index.ts";
import type { Theme } from "../../ui/index.ts";

export interface InteractiveProjectTrust {
	status(): string;
	skippedAtStartup: boolean;
	bindUI(ui: ProjectTrustContext["ui"] | undefined): void;
	options(cwd: string): Promise<readonly { label: string; save(): Promise<string> }[]>;
}

export interface InteractiveModeOptions {
	terminal?: Terminal;
	tuiMode?: TuiMode;
	/** The CLI can delay SessionStart until the renderer is mounted. */
	initializeRuntime?: boolean;
	projectTrust?: InteractiveProjectTrust;
	themes?: () => readonly Theme[];
	themePaths?: readonly string[] | ((cwd: string) => readonly string[]);
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	hooks?: () => readonly HookDeclaration[];
	hookDiagnostics?: readonly HookLoadDiagnostic[] | (() => readonly HookLoadDiagnostic[]);
	startupEvents?: readonly RuntimeEvent[];
	startupWarnings?: () => Iterable<string>;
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
