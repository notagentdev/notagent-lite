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
		selected?: ModelThinkingLevel;
		session?: ModelThinkingLevel;
		saved?: Readonly<Record<string, ModelThinkingLevel>>;
		defaultLevel?: ModelThinkingLevel;
	} = {},
): ModelThinkingLevel {
	if (!model?.reasoning) return "off";
	return clampThinkingLevel(
		model,
		options.explicit ??
			options.selected ??
			options.session ??
			options.saved?.[`${model.provider}/${model.id}`] ??
			options.defaultLevel ??
			DEFAULT_THINKING_LEVEL,
	);
}
