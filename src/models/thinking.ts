import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";

export const DEFAULT_THINKING_LEVEL = "medium";
export const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
export { getSupportedThinkingLevels };

export function isThinkingLevel(value: string): value is ModelThinkingLevel {
	return THINKING_LEVELS.some((level) => level === value);
}

export function effectiveThinkingLevel(
	model: Model<Api> | undefined,
	options: {
		explicit?: ModelThinkingLevel;
		session?: {
			model: { provider: string; id: string; reasoning?: boolean };
			thinkingLevel?: ModelThinkingLevel;
		};
		saved?: Readonly<Record<string, ModelThinkingLevel>>;
		defaultLevel?: ModelThinkingLevel;
	} = {},
): ModelThinkingLevel {
	if (!model?.reasoning) return "off";
	const { session } = options;
	const sameModel =
		session?.model.provider === model.provider && session.model.id === model.id && session.model.reasoning !== false;
	return clampThinkingLevel(
		model,
		options.explicit ??
			(sameModel ? session.thinkingLevel : undefined) ??
			options.saved?.[`${model.provider}/${model.id}`] ??
			(session?.model.reasoning ? session.thinkingLevel : undefined) ??
			options.defaultLevel ??
			DEFAULT_THINKING_LEVEL,
	);
}
