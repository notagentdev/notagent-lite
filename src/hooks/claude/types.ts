/** Every event of the Claude Code hook contract, in the order of its documentation. */
export const CLAUDE_HOOK_EVENTS = [
	"SessionStart",
	"Setup",
	"InstructionsLoaded",
	"UserPromptSubmit",
	"UserPromptExpansion",
	"PreSkillShellCommand",
	"MessageDisplay",
	"PreToolUse",
	"PermissionRequest",
	"PermissionDenied",
	"PostToolUse",
	"PostToolUseFailure",
	"PostToolBatch",
	"Notification",
	"SubagentStart",
	"SubagentStop",
	"TaskCreated",
	"TaskCompleted",
	"Stop",
	"StopFailure",
	"Interrupt",
	"TeammateIdle",
	"ConfigChange",
	"CwdChanged",
	"DirectoryAdded",
	"FileChanged",
	"WorktreeCreate",
	"WorktreeRemove",
	"PreCompact",
	"PostCompact",
	"PreModelSwitch",
	"PostModelSwitch",
	"SessionEnd",
	"Elicitation",
	"ElicitationResult",
] as const;

export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

/** Events of features that notagent-lite does not have. Their hooks load, but nothing triggers them. */
export const UNTRIGGERED_CLAUDE_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
	"PreSkillShellCommand",
	"PermissionDenied",
	"SubagentStart",
	"SubagentStop",
	"TaskCreated",
	"TaskCompleted",
	"TeammateIdle",
	"CwdChanged",
	"DirectoryAdded",
	"WorktreeCreate",
	"WorktreeRemove",
]);

interface CommonFields {
	/** One permission rule that a tool call must match. */
	readonly if?: string;
	/** Seconds. */
	readonly timeout?: number;
	readonly statusMessage?: string;
	readonly once?: boolean;
}

type OnFailure = "continue" | "block";

export interface CommandHandler extends CommonFields {
	readonly type: "command";
	readonly command: string;
	/** Exec form: `command` is started directly with these arguments. */
	readonly args?: readonly string[];
	readonly async?: boolean;
	readonly asyncRewake?: boolean;
	/** Stands before the output of an `asyncRewake` hook that wakes the model. */
	readonly rewakeMessage?: string;
	/** Tells the user why the model woke up. */
	readonly rewakeSummary?: string;
	readonly shell?: "bash" | "powershell";
	readonly onFailure?: OnFailure;
}

export interface HttpHandler extends CommonFields {
	readonly type: "http";
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly allowedEnvVars?: readonly string[];
	readonly onFailure?: OnFailure;
}

export interface McpToolHandler extends CommonFields {
	readonly type: "mcp_tool";
	readonly server: string;
	readonly tool: string;
	readonly input?: Readonly<Record<string, unknown>>;
	readonly onFailure?: OnFailure;
}

export interface PromptHandler extends CommonFields {
	readonly type: "prompt" | "agent";
	readonly prompt: string;
	readonly model?: string;
	readonly continueOnBlock?: boolean;
}

export type ClaudeHandler = CommandHandler | HttpHandler | McpToolHandler | PromptHandler;

export interface ClaudeHookOrigin {
	readonly kind: "settings" | "plugin" | "skill";
	/** The file that declares the hook. */
	readonly source: string;
	/** Plugin or skill name. */
	readonly name?: string;
	readonly pluginRoot?: string;
	readonly pluginData?: string;
	/** The directory that a `/path` pattern in `if` starts from. */
	readonly anchor: string;
}

export interface ClaudeHook {
	readonly event: ClaudeHookEvent;
	readonly matcher?: string;
	readonly handler: ClaudeHandler;
	readonly origin: ClaudeHookOrigin;
}

export interface ClaudeHookConfig {
	readonly hooks: readonly ClaudeHook[];
	/** URL patterns that HTTP hooks may call. Undefined allows every URL. */
	readonly allowedHttpHookUrls?: readonly string[];
	/** Environment variables that HTTP hook headers may use. Undefined allows each hook's own list. */
	readonly httpHookAllowedEnvVars?: readonly string[];
	/** Settings files that were considered, for the ConfigChange event. */
	readonly files: readonly ClaudeConfigFile[];
	/** Settings from each file before merging, so a failed read can reuse just that file. */
	readonly layers?: readonly ClaudeHookLayer[];
	readonly loadErrors?: readonly ClaudeHookDiagnostic[];
	/** `disableAllHooks` in a notagent-lite file. It also turns off hooks in native format and hooks of skills. */
	readonly disabled?: boolean;
}

export interface ClaudeHookLayer
	extends Pick<ClaudeHookConfig, "hooks" | "allowedHttpHookUrls" | "httpHookAllowedEnvVars" | "disabled"> {
	readonly path?: string;
	readonly pluginRoot?: string;
	readonly foreign: boolean;
}

export interface ClaudeConfigFile {
	readonly path: string;
	readonly source: "user_settings" | "project_settings" | "local_settings";
}

export type PermissionDecision = "allow" | "deny" | "ask" | "defer";

/** `hookSpecificOutput`, with fields checked for the event that the hook ran on. */
export interface SpecificOutput {
	readonly additionalContext?: string;
	readonly permissionDecision?: PermissionDecision;
	readonly permissionDecisionReason?: string;
	readonly updatedInput?: Readonly<Record<string, unknown>>;
	/** PermissionRequest. */
	readonly decision?: {
		readonly behavior: "allow" | "deny";
		readonly updatedInput?: Readonly<Record<string, unknown>>;
		readonly message?: string;
		readonly interrupt?: boolean;
	};
	readonly updatedToolOutput?: unknown;
	readonly updatedMCPToolOutput?: unknown;
	readonly sessionTitle?: string;
	readonly suppressOriginalPrompt?: boolean;
	readonly initialUserMessage?: string;
	readonly watchPaths?: readonly string[];
	readonly reloadSkills?: boolean;
	readonly displayContent?: string;
	/** Elicitation and ElicitationResult. */
	readonly action?: "accept" | "decline" | "cancel";
	readonly content?: Readonly<Record<string, unknown>>;
}

/** The JSON output object of a hook. */
export interface ClaudeHookOutput {
	readonly continue?: boolean;
	readonly stopReason?: string;
	readonly systemMessage?: string;
	readonly terminalSequence?: string;
	/** Replaces the `rewakeSummary` of the declaration. */
	readonly rewakeSummary?: string;
	readonly decision?: "approve" | "block";
	readonly reason?: string;
	readonly specific?: SpecificOutput;
}

/** What one hook run came to, after its exit code and output were read. */
export interface ClaudeHookRun {
	readonly hook: ClaudeHook;
	/** `cancelled` is a run that the caller stopped, `error` a non-blocking failure. */
	readonly status: "success" | "blocked" | "error" | "cancelled";
	/** The reason of a block, or the message of an error. */
	readonly message?: string;
	readonly output?: ClaudeHookOutput;
	/** Plain-text stdout of a successful run. */
	readonly text?: string;
	/** A prompt or agent hook answered `ok: false` and ends the turn. */
	readonly endsTurn?: boolean;
	readonly timedOut?: boolean;
	/** The run is blocked because it failed, not because the hook decided so. */
	readonly failed?: boolean;
}

export interface ClaudeHookDiagnostic {
	readonly level: "warning";
	readonly source: string;
	readonly message: string;
}
