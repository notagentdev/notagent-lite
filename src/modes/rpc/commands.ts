import type { SessionRuntime } from "../../core/index.ts";
import { getResourceCommands } from "../../resources/index.ts";
import type { SessionEntry, SessionManager } from "../../session/index.ts";
import { queueText } from "../json.ts";
import type { RpcCommands, RpcResults, RpcSessionState } from "./protocol.ts";
import { forkMessages, lastAssistantText } from "./session-data.ts";

type ManagedCommand = Exclude<keyof RpcCommands, "prompt" | "abort" | "abort_bash" | "abort_retry">;
type Handlers = {
	[Name in ManagedCommand]: (
		command: RpcCommands[Name],
	) => RpcResults[Name] extends undefined ? void | Promise<void> : RpcResults[Name] | Promise<RpcResults[Name]>;
};

export function createCommandHandler(runtime: SessionRuntime) {
	let entryIndex: { manager: SessionManager; entries: SessionEntry[]; offsets: Map<string, number> } | undefined;
	function indexedEntries(manager: SessionManager) {
		if (entryIndex?.manager !== manager || entryIndex.entries.length !== manager.getEntryCount()) {
			const entries = manager.getEntries();
			entryIndex = { manager, entries, offsets: new Map(entries.map(({ id }, index) => [id, index])) };
		}
		return entryIndex;
	}
	const handlers: Handlers = {
		steer: async ({ message, images }) => ({ disposition: await runtime.steer(message, images, { source: "rpc" }) }),
		follow_up: async ({ message, images }) => ({
			disposition: await runtime.followUp(message, images, { source: "rpc" }),
		}),
		clear_queue: () => queueText(runtime.clearQueue()),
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
		export_html: () => {
			throw new Error("HTML export is not available in notagent-lite.");
		},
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
		get_entries: ({ since, limit }) => {
			const manager = runtime.sessionManager;
			const leafId = manager.getLeafId();
			if (since === undefined && limit === undefined) return { entries: manager.getEntries(), leafId };
			const { entries, offsets } = indexedEntries(manager);
			const index = since === undefined ? -1 : offsets.get(since);
			if (index === undefined) throw new Error(`Entry not found: ${since}`);
			const start = index + 1;
			const end = limit === undefined ? entries.length : start + limit;
			return {
				entries: entries.slice(start, end),
				leafId,
				nextSince: end < entries.length ? entries[end - 1]?.id : undefined,
			};
		},
		get_tree: () => ({ tree: runtime.sessionManager.getTree(), leafId: runtime.sessionManager.getLeafId() }),
		get_last_assistant_text: () => ({ text: lastAssistantText(runtime.messages) }),
		set_session_name: ({ name }) => {
			const trimmed = name.trim();
			if (!trimmed) throw new Error("Session name cannot be empty");
			return runtime.setSessionName(trimmed);
		},
		get_messages: ({ offset = 0, limit }) => {
			const messages = runtime.messages;
			const end = limit === undefined ? messages.length : offset + limit;
			return {
				messages: offset === 0 && end >= messages.length ? messages : messages.slice(offset, end),
				nextOffset: end < messages.length ? end : undefined,
			};
		},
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
