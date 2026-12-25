/** Every feature is off unless `default` says otherwise. */
export const experimentalFeatures = {
	compactPrompt: {
		description: "Shortens large built-in prompts and guides the model to batch independent calls.",
		risk: "A model that ignores batching guidance can still take one request per file.",
	},
	unchangedReads: {
		description: "Points repeated reads of a large, unchanged range to its earlier visible result.",
		risk: "The model must consult the earlier result for exact text.",
	},
	leanMutations: {
		description: "Shortens successful large write and edit confirmations to the path and, for edits, the block count.",
		risk: "Small mutations keep their original cost and savings on large ones can be modest.",
	},
	shellPreview: {
		description: "Shows the head and tail of long foreground shell logs and saves the full output.",
		risk: "A diagnostic in the omitted middle can cost an extra lookup.",
	},
	searchPreview: {
		description: "Shows the first and last matches of wide grep, find and ls results and saves the full listing.",
		risk: "A match in the omitted middle can take another request to find.",
	},
	repeatBreaker: {
		description:
			"Detects repeated calls and repeated call sequences (doom loops), reminds the model to change course, and blocks the next batch after twelve repetitions.",
		risk: "Legitimate polling can stop before the result changes.",
	},
	pruneOutputs: {
		description: "Replaces older large tool results after a fold or compaction with instructions for recovery.",
		risk: "Restoring and reading exact output can cost two extra requests.",
	},
	quietShell: {
		description:
			"Lets the model mark a shell command quiet. On success it gets only ok and the output is saved to a file.",
		risk: "A model that marks a command quiet and then needs its output takes an extra request to read the file.",
	},
	thenRun: {
		default: true,
		description: "Lets an edit or write call run a shell command after the change and return both results at once.",
		risk: "A reply that contains an edit or write runs its tool calls one after another.",
	},
	packOutputs: {
		default: true,
		description:
			"Shortens large tool results to their start and end once two requests carried them in full. The model can read the original by id.",
		risk: "A result the model needs again takes an extra request, and reasoning after the changed place can be dropped.",
	},
} as const;

export type ExperimentalFeature = keyof typeof experimentalFeatures;
export type ExperimentalSettings = Record<ExperimentalFeature, boolean>;
export const experimentalNames = Object.freeze(Object.keys(experimentalFeatures) as ExperimentalFeature[]);

export function isExperimentalFeature(name: string): name is ExperimentalFeature {
	return Object.hasOwn(experimentalFeatures, name);
}

export function isOnByDefault(name: ExperimentalFeature): boolean {
	return "default" in experimentalFeatures[name];
}

/** The saved choices, with each feature's default where there is none. */
export function resolveExperimental(settings?: Partial<ExperimentalSettings>): ExperimentalSettings {
	return onlyExperiments(experimentalNames.filter((name) => settings?.[name] ?? isOnByDefault(name)));
}

/** Exactly these features on, whatever the defaults are. */
export function onlyExperiments(enabled: readonly ExperimentalFeature[]): ExperimentalSettings {
	return Object.fromEntries(experimentalNames.map((name) => [name, enabled.includes(name)])) as ExperimentalSettings;
}
