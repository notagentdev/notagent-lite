import type { AppMode, SettingsManagerContract } from "../config/index.ts";
import type { CreateSessionRuntimeOptions } from "../core/index.ts";
import {
	isThinkingLevel,
	type ModelRuntime,
	resolveCliModel,
	resolveModelScopeFromModels,
	selectInitialModel,
} from "../models/index.ts";
import type { SessionManager } from "../session/index.ts";
import type { Args } from "./args.ts";

type ModelOptions = Pick<CreateSessionRuntimeOptions, "model" | "thinkingLevel" | "scopedModels">;

export async function selectModel(
	args: Args,
	modelRuntime: ModelRuntime,
	settings: SettingsManagerContract,
	session: SessionManager,
	mode: AppMode,
	signal: AbortSignal,
	report: (message: string) => void,
): Promise<ModelOptions> {
	const explicit = await resolveCliModel({
		cliProvider: args.provider,
		cliModel: args.model,
		cliThinking: args.thinking,
		inlineApiKey: args.apiKey !== undefined,
		modelRuntime,
	});
	if (explicit.error) throw new Error(explicit.error);
	if (explicit.warning) report(explicit.warning);
	if (explicit.model && args.apiKey)
		await modelRuntime.setRuntimeApiKey(explicit.model.provider, args.apiKey, { signal });

	const oneShot = mode === "print" || mode === "json";
	const patterns = args.models ?? (explicit.model && oneShot ? [] : settings.getEnabledModels()) ?? [];
	const selectedProvider = oneShot && args.provider ? explicit.model?.provider : undefined;
	const needsCatalog = !explicit.model || patterns.length > 0;
	const localKeyScope = args.apiKey !== undefined && !explicit.model;
	if (localKeyScope && !patterns.length) throw new Error("--api-key requires --model or --models.");
	const available = needsCatalog
		? localKeyScope
			? modelRuntime.getModels()
			: await modelRuntime.getAvailable(selectedProvider, { signal })
		: [];
	const { scopedModels, diagnostics } = resolveModelScopeFromModels(patterns, available);
	for (const diagnostic of diagnostics) report(diagnostic.message);
	const branch = session.getBranch();
	const previous = branch.findLast((entry) => entry.type === "model_change");
	const thinking = branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel;
	const defaultProvider = settings.getDefaultProvider();
	const defaultModelId = settings.getDefaultModel();
	const scopedKeyModel = localKeyScope
		? (scopedModels.find(({ model }) => model.provider === defaultProvider && model.id === defaultModelId) ??
			scopedModels[0])
		: undefined;
	if (localKeyScope && !scopedKeyModel) throw new Error("--api-key requires a model selected by --models.");
	if (scopedKeyModel && args.apiKey)
		await modelRuntime.setRuntimeApiKey(scopedKeyModel.model.provider, args.apiKey, { signal });
	const selected = selectInitialModel(
		{
			modelRuntime,
			explicit: explicit.model ? { model: explicit.model, thinkingLevel: explicit.thinkingLevel } : scopedKeyModel,
			session: previous && {
				provider: previous.provider,
				modelId: previous.modelId,
				reasoning: modelRuntime.getModel(previous.provider, previous.modelId)?.reasoning,
				thinkingLevel: thinking !== undefined && isThinkingLevel(thinking) ? thinking : undefined,
			},
			scopedModels,
			defaultModelId,
			defaultProvider,
			explicitThinking: args.thinking,
			defaultThinkingLevel: settings.getDefaultThinkingLevel(),
			modelThinkingLevels: settings.getAllModelThinkingLevels(),
		},
		available,
	);
	if (selected.fallbackMessage) report(selected.fallbackMessage);
	return { model: selected.model, thinkingLevel: selected.model ? selected.thinkingLevel : undefined, scopedModels };
}
