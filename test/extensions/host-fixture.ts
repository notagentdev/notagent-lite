import { fileURLToPath } from "node:url";
import type { ExtensionActions, ExtensionContextActions, HostedLoadResult } from "../../src/extensions/index.ts";
import { ExtensionRunner } from "../../src/extensions/index.ts";
import { ModelRegistry, ModelRuntime } from "../../src/models/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { createBuiltinTheme } from "../../src/ui/index.ts";

export const codingAgentEntry = fileURLToPath(new URL("./fixtures/coding-agent.ts", import.meta.url));

export const theme = createBuiltinTheme("dark", "truecolor");

const noAction = () => undefined;

export async function bindHost(
	loaded: HostedLoadResult,
	cwd: string,
	actions: Partial<ExtensionActions> = {},
	context: Partial<ExtensionContextActions> = {},
) {
	const models = await ModelRuntime.create({ providerFactories: {} });
	const registry = new ModelRegistry(models);
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, SessionManager.inMemory(cwd), registry, {
		getTheme: () => theme,
	});
	runner.bindCore(
		{
			sendMessage: noAction,
			sendUserMessage: noAction,
			appendEntry: noAction,
			setSessionName: noAction,
			getSessionName: noAction,
			setLabel: noAction,
			getActiveTools: () => [],
			getAllTools: () => [],
			getSettings: () => ({}),
			setActiveTools: noAction,
			refreshTools: noAction,
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "off",
			setThinkingLevel: noAction,
			...actions,
		},
		{
			getModel: noAction,
			getScopedModels: () => [],
			isIdle: () => true,
			isProjectTrusted: () => true,
			getSignal: noAction,
			abort: noAction,
			hasPendingMessages: () => false,
			shutdown: noAction,
			getContextUsage: noAction,
			compact: noAction,
			getSystemPrompt: () => "base prompt",
			...context,
		},
	);
	return runner;
}
