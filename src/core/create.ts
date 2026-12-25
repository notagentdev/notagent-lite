import type { AgentMessage, ThinkingLevel, ToolExecutionMode } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ExperimentalSettings, SettingsManagerContract } from "../config/index.ts";
import type {
	ExtensionMode,
	ExtensionRunner,
	ExtensionUIContext,
	SessionStartEvent,
	ToolDefinition,
} from "../extensions/index.ts";
import type { ClaudeHookConfig, HookDeclaration } from "../hooks/index.ts";
import type { ModelRuntime, ScopedModel, StreamOptions } from "../models/index.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "../resources/index.ts";
import type { SessionManager } from "../session/index.ts";
import type { ShellRunner, ToolsOptions } from "../tools/index.ts";
import { SessionRuntime } from "./runtime.ts";

export interface SessionDependencies {
	settings: SettingsManagerContract;
	/** Whether tool selection starts from defaults and restores the branch's recorded loadout. */
	usesDefaultTools?: boolean;
	/** CLI modifiers and exclusions applied when restoring the branch's recorded loadout. */
	defaultToolModifiers?: readonly string[];
	excludeRestoredTool?: (name: string) => boolean;
	models: ModelRuntime;
	resources: ResourceLoader;
	shell: ShellRunner;
	/** A backend invocation for hooks that omits the interactive shell prefix. */
	hookShell?: ShellRunner;
	hooks?: readonly HookDeclaration[];
	/** Hooks in Claude Code format. */
	claudeHooks?: ClaudeHookConfig;
	projectTrusted?: boolean;
	extensions?: ExtensionRunner;
	/** Agent directory for tool subprocesses and automatic hook discovery. */
	agentDir?: string;
	/** Apply owner-attributed theme paths through the run mode's theme loader. */
	applyThemePaths?: (paths: NonNullable<ResourceExtensionPaths["themePaths"]>) => void | Promise<void>;
}

type RequestOptions = Omit<
	Extract<StreamOptions, { streamMode?: undefined }>,
	"signal" | "reasoning" | "streamMode" | "route" | "beforeDispatch"
>;

export interface RequestSelection {
	model?: Model<string>;
	thinkingLevel?: ThinkingLevel;
	messages?: readonly AgentMessage[];
	options?: RequestOptions;
}

export interface CreateSessionRuntimeOptions extends SessionDependencies {
	session: SessionManager;
	/** Process-only feature selection, overriding the saved settings. */
	experimental?: Readonly<ExperimentalSettings>;
	/** Build disposable resources and a fresh extension runner for a proposed session generation.
	 * Use an independent model runtime if either generation registers extension providers. */
	buildGeneration?: (
		session: SessionManager,
		reason: Exclude<SessionStartEvent["reason"], "startup">,
		signal: AbortSignal,
	) => SessionDependencies | Promise<SessionDependencies>;
	model?: Model<string>;
	thinkingLevel?: ThinkingLevel;
	scopedModels?: readonly ScopedModel[];
	folding?: boolean;
	activeTools?: string[];
	customTools?: readonly ToolDefinition[];
	toolOptions?: ToolsOptions;
	toolExecution?: ToolExecutionMode;
	ui?: ExtensionUIContext;
	mode?: ExtensionMode;
	startSource?: string;
	/** Runs the Setup hooks before the first SessionStart hooks. */
	setup?: "init" | "maintenance";
	onShutdown?: () => void;
	reportStartup?: ConstructorParameters<typeof SessionRuntime>[1];
	streamOptions?: RequestOptions;
	prepareRequest?: (
		selection: Pick<RequestSelection, "model" | "thinkingLevel"> & {
			signal: AbortSignal;
			requestIndex: number;
		},
	) => RequestSelection | undefined | Promise<RequestSelection | undefined>;
}

export async function createSessionRuntime(options: CreateSessionRuntimeOptions): Promise<SessionRuntime> {
	const runtime = new SessionRuntime(options, options.reportStartup);
	try {
		await runtime.initialize();
		return runtime;
	} catch (error) {
		try {
			await runtime.dispose();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Session initialization and cleanup failed");
		}
		throw error;
	}
}
