import type { SessionRuntime } from "../../core/index.ts";
import { getResourceCommands } from "../../resources/index.ts";
import { exportSessionHtml } from "./export.ts";
import type { RpcCommands, RpcResults, RpcSessionState } from "./protocol.ts";
import { forkMessages, lastAssistantText } from "./session-data.ts";

type ManagedCommand = Exclude<keyof RpcCommands, "prompt" | "abort" | "abort_bash" | "abort_retry">;
type Handlers = {
	[Name in ManagedCommand]: (
		command: RpcCommands[Name],
	) => RpcResults[Name] extends undefined ? void | Promise<void> : RpcResults[Name] | Promise<RpcResults[Name]>;
};

export function createCommandHandler(runtime: SessionRuntime, signal: AbortSignal) {
	const handlers: Handlers = {
		steer: async ({ message, images }) => ({ disposition: await runtime.steer(message, images, { source: "rpc" }) }),
		follow_up: async ({ message, images }) => ({
			disposition: await runtime.followUp(message, images, { source: "rpc" }),
		}),
		clear_queue: () => runtime.clearQueue(),
		new_session: ({ parentSession }) => runtime.newSession({ parentSession }),
		get_state: (): RpcSessionState => ({
			model: runtime.model,
			thinkingLevel: runtime.thinkingLevel,
			isStreaming: runtime.isStreaming,
			isCompacting: runtime.isCompacting,
			steeringMode: runtime.steeringMode,
			followUpMode: runtime.followUpMode,
			sessionFile: runtime.sessionFile,
			sessionId: runtime.sessionId,
			sessionName: runtime.sessionName,
			autoCompactionEnabled: runtime.autoCompactionEnabled,
			messageCount: runtime.messages.length,
			pendingMessageCount: runtime.pendingMessageCount,
		}),
		set_model: async ({ provider, modelId }) => {
			const model = runtime.modelRuntime
				.getAvailableSnapshot()
				.find((model) => model.provider === provider && model.id === modelId);
			if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
			await runtime.setModel(model);
			return model;
		},
		cycle_model: async () => (await runtime.cycleModel()) ?? null,
		get_available_models: () => ({ models: [...runtime.modelRuntime.getAvailableSnapshot()] }),
		set_thinking_level: ({ level }) => runtime.setThinkingLevel(level),
		cycle_thinking_level: async () => {
			const level = await runtime.cycleThinkingLevel();
			return level ? { level } : null;
		},
		get_available_thinking_levels: () => ({ levels: runtime.getAvailableThinkingLevels() }),
		set_steering_mode: ({ mode }) => runtime.setSteeringMode(mode),
		set_follow_up_mode: ({ mode }) => runtime.setFollowUpMode(mode),
		compact: ({ customInstructions }) => runtime.compact(customInstructions),
		set_auto_compaction: ({ enabled }) => runtime.setAutoCompactionEnabled(enabled),
		set_auto_retry: ({ enabled }) => runtime.setAutoRetryEnabled(enabled),
		bash: ({ command, id, excludeFromContext }) => runtime.executeBash(command, undefined, { id, excludeFromContext }),
		get_session_stats: () => runtime.getSessionStats(),
		export_html: async ({ outputPath }) => ({ path: await exportSessionHtml(runtime, outputPath, signal) }),
		switch_session: ({ sessionPath }) => runtime.switchSession(sessionPath),
		fork: async ({ entryId }) => {
			const { cancelled, editorText } = await runtime.fork(entryId);
			return { cancelled, text: editorText ?? "" };
		},
		clone: () => {
			const leaf = runtime.sessionManager.getLeafId();
			if (!leaf) throw new Error("Cannot clone session: no current entry selected");
			return runtime.fork(leaf, { position: "at" }).then(({ cancelled }) => ({ cancelled }));
		},
		get_fork_messages: () => ({ messages: forkMessages(runtime) }),
		get_entries: ({ since }) => {
			const manager = runtime.sessionManager;
			let entries = manager.getEntries();
			if (since !== undefined) {
				const index = entries.findIndex(({ id }) => id === since);
				if (index < 0) throw new Error(`Entry not found: ${since}`);
				entries = entries.slice(index + 1);
			}
			return { entries, leafId: manager.getLeafId() };
		},
		get_tree: () => ({ tree: runtime.sessionManager.getTree(), leafId: runtime.sessionManager.getLeafId() }),
		get_last_assistant_text: () => ({ text: lastAssistantText(runtime.messages) }),
		set_session_name: ({ name }) => {
			const trimmed = name.trim();
			if (!trimmed) throw new Error("Session name cannot be empty");
			return runtime.setSessionName(trimmed);
		},
		get_messages: () => ({ messages: runtime.messages }),
		get_commands: () => ({
			commands: [
				...runtime.extensionRunner.getRegisteredCommands().map(({ invocationName, description, sourceInfo }) => ({
					name: invocationName,
					description,
					source: "extension" as const,
					sourceInfo,
				})),
				...getResourceCommands(runtime.promptTemplates, runtime.resourceLoader.getSkills().skills),
			],
		}),
	};

	return <Name extends ManagedCommand>(type: Name, command: RpcCommands[Name]) => handlers[type](command);
}
