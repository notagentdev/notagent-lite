import type { ExtensionActions, ExtensionContextActions } from "../extensions/index.ts";
import { getResourceCommands } from "../resources/index.ts";
import type { Generation } from "./generation.ts";
import type { SessionRuntime } from "./runtime.ts";

export function bindExtensionActions(runtime: SessionRuntime, generation: Generation, sharesModels: boolean): void {
	const { extensions, models, session } = generation;
	const guarded =
		<Args extends unknown[], Result>(action: (...args: Args) => Result, journalOnly = false) =>
		(...args: Args): Result => {
			if (!(journalOnly ? generation.acceptJournalActions : generation.acceptActions))
				throw new Error("Extension generation is inactive");
			return action(...args);
		};
	const actions: ExtensionActions = {
		sendMessage: guarded((message, options) => {
			if (options?.onlyIfIdle || options?.deliverAs === "beforeNextRequest") {
				generation.detach(runtime.sendCustomMessage(message, options));
				return;
			}
			if (generation.starting && !options?.triggerTurn && options?.deliverAs !== "nextTurn") {
				generation.detach(
					generation.commit({ ...message, role: "custom", timestamp: Date.now() }, { announce: true, recover: true }),
				);
				return;
			}
			generation.detach(runtime.whenReady(generation, () => runtime.sendCustomMessage(message, options)));
		}),
		sendUserMessage: guarded((content, options) =>
			generation.detach(runtime.whenReady(generation, () => runtime.sendUserMessage(content, options))),
		),
		appendEntry: guarded(
			(type, data) =>
				generation.detach(
					generation.writes.run(async () => generation.announceEntry(await session.appendCustomEntry(type, data))),
				),
			true,
		),
		setSessionName: guarded((name) => generation.detach(generation.setSessionName(name)), true),
		getSessionName: () => session.getSessionName(),
		setLabel: guarded(
			(id, label) =>
				generation.detach(
					generation.writes.run(async () => generation.announceEntry(await session.appendLabelChange(id, label))),
				),
			true,
		),
		getActiveTools: () => generation.catalog.active.slice(),
		getAllTools: () => generation.catalog.getAll(),
		getSettings: () => ({
			...generation.settings.getSettings(),
			codemode: generation.settings.getCodemodeSettings(),
		}),
		setActiveTools: guarded((names) => runtime.setActiveTools(names)),
		refreshTools: () => generation.markToolsDirty(),
		getCommands: () => [
			...extensions.getRegisteredCommands().map(({ invocationName, description, sourceInfo }) => ({
				name: invocationName,
				description,
				source: "extension" as const,
				sourceInfo,
			})),
			...getResourceCommands(generation.resources.getPrompts().prompts, generation.resources.getSkills().skills),
		],
		setModel: guarded((model) => runtime.setExtensionModel(model)),
		getThinkingLevel: () => generation.thinking,
		setThinkingLevel: guarded((level) => generation.detach(runtime.setThinkingLevel(level))),
	};
	const context: ExtensionContextActions = {
		getModel: () => generation.model,
		getScopedModels: () => runtime.scopedModels,
		isIdle: () => runtime.isIdle,
		isProjectTrusted: () => runtime.projectTrusted,
		getSignal: () => generation.signal,
		abort: () => {
			generation.detach(runtime.abort());
		},
		hasPendingMessages: () => generation.queue.pendingCount > 0,
		shutdown: guarded(() => runtime.requestShutdown()),
		getContextUsage: () => runtime.getContextUsage(),
		getSystemPrompt: () => generation.requestSystemPrompt,
		getSystemPromptOptions: () => structuredClone(generation.systemOptions),
		compact: guarded((options) => {
			generation.detach(
				runtime.compact(options?.customInstructions).then(
					(result) => options?.onComplete?.(result),
					(error: unknown) => {
						if (!options?.onError) throw error;
						options.onError(error instanceof Error ? error : new Error(String(error)));
					},
				),
			);
		}),
		getCallableTools: () => generation.catalog.callable.slice(),
		executeTool: guarded((parent, name, args, options) =>
			generation.toolWork.nested(generation, parent, name, args, options),
		),
	};
	let binding = true;
	let stagedRegistrationError: Error | undefined;
	const changeProvider = (change: () => void) => {
		if (binding && sharesModels) {
			stagedRegistrationError = new Error("Session replacement requires isolated extension provider registrations");
			throw stagedRegistrationError;
		}
		generation.registeredProviders = true;
		change();
	};
	extensions.bindCore(actions, context, {
		registerProvider: (name, config) => changeProvider(() => models.registerProvider(name, config)),
		registerNativeProvider: (provider) => changeProvider(() => models.registerProvider(provider)),
		unregisterProvider: (name) => changeProvider(() => models.unregisterProvider(name)),
		registerVirtualModel: (definition) => changeProvider(() => models.registerVirtualModel(definition)),
		unregisterVirtualModel: (provider, id) => changeProvider(() => models.unregisterVirtualModel(provider, id)),
	});
	extensions.setElicitationPolicy(generation.claude.elicitationPolicy);
	binding = false;
	if (stagedRegistrationError) throw stagedRegistrationError;
	extensions.bindCommandContext({
		waitForIdle: () => runtime.waitForIdle(),
		newSession: guarded((options) => runtime.newSession(options)),
		fork: guarded((id, options) => runtime.fork(id, options)),
		navigateTree: guarded((id, options) => runtime.navigateTree(id, options)),
		switchSession: guarded((path, options) => runtime.switchSession(path, options)),
		reload: guarded(() => runtime.reload()),
	});
	generation.restoreSelection();
}
