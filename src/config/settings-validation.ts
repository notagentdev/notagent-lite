import { isExperimentalFeature } from "./experimental.ts";
import { isRecord } from "./files.ts";
import type { Settings } from "./types.ts";

interface Validator {
	(value: unknown): boolean;
	/** The validator of one member, for values whose other members stay usable. */
	member?: (key: string) => Validator | undefined;
}
type Fields = Readonly<Record<string, Validator>>;

const string: Validator = (value) => typeof value === "string";
const boolean: Validator = (value) => typeof value === "boolean";
const number: Validator = (value) => typeof value === "number" && Number.isFinite(value);
const tokenCount: Validator = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const oneOf =
	(...values: unknown[]): Validator =>
	(value) =>
		values.includes(value);
const either =
	(first: Validator, second: Validator): Validator =>
	(value) =>
		first(value) || second(value);
const withMembers = (validate: Validator, member: Validator["member"]): Validator =>
	Object.assign(validate, { member });
const list = (item: Validator): Validator =>
	withMembers(
		(value) => Array.isArray(value) && value.every(item),
		() => item,
	);
const record = (item: Validator): Validator =>
	withMembers(
		(value) => isRecord(value) && Object.values(value).every(item),
		() => item,
	);
const shape = (fields: Fields): Validator =>
	withMembers((value) => isRecord(value) && invalidField(value, fields) === undefined, memberOf(fields));

function memberOf(fields: Fields) {
	return (key: string) => (Object.hasOwn(fields, key) ? fields[key] : undefined);
}

function invalidField(data: Record<string, unknown>, fields: Fields): string | undefined {
	return Object.entries(fields).find(([key, validate]) => data[key] !== undefined && !validate(data[key]))?.[0];
}

// A list of names is used as a whole: without its wrong entry it would select something else.
const strings: Validator = (value) => Array.isArray(value) && value.every(string);
const thinking = oneOf("off", "minimal", "low", "medium", "high", "xhigh", "max");
const queueMode = oneOf("all", "one-at-a-time");
const booleanAuto = either(boolean, oneOf("auto"));
const compactionTokens = { reserveTokens: tokenCount, keepRecentTokens: tokenCount };
const providerRetry = shape({ timeoutMs: number, maxRetries: number, maxRetryDelayMs: number });
const timeout: Validator = (value) =>
	(typeof value === "number" && Number.isFinite(value) && value >= 0) ||
	(typeof value === "string" &&
		!!value.trim() &&
		(value.trim().toLowerCase() === "disabled" || (Number.isFinite(Number(value)) && Number(value) >= 0)));

const fields = {
	$schema: string,
	history: shape({ persistence: oneOf("save-all", "none"), maxBytes: tokenCount }),
	notifications: shape({
		enabled: boolean,
		method: oneOf("auto", "osc9", "osc777", "bel"),
		condition: oneOf("unfocused", "always"),
	}),
	defaultProvider: string,
	defaultModel: string,
	defaultThinkingLevel: thinking,
	modelThinkingLevels: record(thinking),
	transport: oneOf("auto", "sse", "websocket", "websocket-cached"),
	steeringMode: queueMode,
	followUpMode: queueMode,
	theme: string,
	contextFolding: boolean,
	automaticFolding: boolean,
	experimental: withMembers(
		(value) =>
			isRecord(value) && Object.entries(value).every(([name, v]) => !isExperimentalFeature(name) || boolean(v)),
		(name) => (isExperimentalFeature(name) ? boolean : undefined),
	),
	compaction: shape({ enabled: boolean, ...compactionTokens, modelOverrides: record(shape(compactionTokens)) }),
	branchSummary: shape({ reserveTokens: number, skipPrompt: boolean }),
	retry: shape({
		enabled: boolean,
		maxRetries: number,
		baseDelayMs: number,
		maxAgentDelayMs: number,
		// The older name of provider.maxRetryDelayMs.
		maxDelayMs: number,
		provider: providerRetry,
	}),
	hideThinkingBlock: boolean,
	showCacheMissNotices: boolean,
	externalEditor: string,
	shellPath: string,
	quietStartup: either(boolean, oneOf("header")),
	defaultProjectTrust: oneOf("ask", "always", "never"),
	shellCommandPrefix: string,
	npmCommand: strings,
	packages: list(
		either(
			string,
			(value) =>
				isRecord(value) &&
				string(value.source) &&
				shape({ autoload: boolean, extensions: strings, skills: strings, prompts: strings, themes: strings })(value),
		),
	),
	extensions: strings,
	skills: strings,
	prompts: strings,
	themes: strings,
	enableSkillCommands: boolean,
	terminal: shape({
		showImages: boolean,
		imageWidthCells: number,
		clearOnShrink: boolean,
		resizeReflowMaxRows: tokenCount,
		showTerminalProgress: boolean,
		hyperlinks: booleanAuto,
		images: oneOf("kitty", "iterm2", "auto", false),
		trueColor: booleanAuto,
	}),
	images: shape({ autoResize: boolean, blockImages: boolean }),
	enabledModels: strings,
	defaultTools: strings,
	codemode: shape({ mode: oneOf("on", "only"), inlineBudget: tokenCount }),
	doubleEscapeAction: oneOf("fork", "tree", "none"),
	treeFilterMode: oneOf("default", "no-tools", "user-only", "labeled-only", "all"),
	thinkingBudgets: shape({ minimal: number, low: number, medium: number, high: number }),
	editorPaddingX: number,
	outputPad: oneOf(0, 1),
	autocompleteMaxVisible: number,
	showHardwareCursor: boolean,
	markdown: shape({ showLinkUrls: boolean, codeBlockIndent: string, mermaid: oneOf("off", "final", "streaming") }),
	warnings: shape({ anthropicExtraUsage: boolean }),
	autoSessionName: boolean,
	shellFileChanges: boolean,
	shellEdits: boolean,
	claudeHooks: shape({ user: boolean, project: boolean, plugins: strings }),
	sessionDir: string,
	httpProxy: string,
	httpIdleTimeoutMs: timeout,
	websocketConnectTimeoutMs: timeout,
	tuiMode: oneOf("regular", "fullscreen"),
	fullscreenExitOutput: oneOf("transcript", "resume-hint"),
	fullscreenScrollbar: oneOf("auto", "always", "hidden"),
	fullscreenCopyOnSelect: boolean,
	fullscreenWheelScrollLines: either(number, oneOf("auto")),
} satisfies Record<keyof Settings, Validator>;

const storedFields = {
	...fields,
	lastChangelogVersion: string,
	extensionChangelogVersions: record(string),
	sessionShareDestination: oneOf("auto", "gist", "radius"),
	cacheWarming: oneOf("off", "streaming", "idle"),
	collapseChangelog: boolean,
	enableInstallTelemetry: boolean,
	enableAnalytics: boolean,
	trackingId: string,
};

export function validateSettings(data: Record<string, unknown>): void {
	const invalid = invalidField(data, storedFields);
	if (invalid) throw new Error(`Invalid ${invalid} setting: unexpected value or type`);
}

/** Removes the values with a wrong type from `data` and returns the names of these settings. */
export function removeInvalidSettings(data: object): string[] {
	return isRecord(data) ? removeInvalidMembers(data, memberOf(storedFields), "") : [];
}

function removeInvalidMembers(
	data: Record<string, unknown>,
	member: NonNullable<Validator["member"]>,
	prefix: string,
): string[] {
	const removed: string[] = [];
	for (const [key, value] of Object.entries(data)) {
		const validate = member(key);
		if (value === undefined || !validate || validate(value)) continue;
		const { member: inner } = validate;
		const parts: string[] = [];
		if (inner && isRecord(value)) {
			parts.push(...removeInvalidMembers(value, inner, `${prefix}${key}.`));
		} else if (inner && Array.isArray(value)) {
			data[key] = value.filter((entry, index) => {
				const valid = inner(String(index))?.(entry) ?? true;
				if (!valid) parts.push(`${prefix}${key}[${index}]`);
				return valid;
			});
		}
		if (parts.length && validate(data[key])) {
			removed.push(...parts);
		} else {
			delete data[key];
			removed.push(prefix + key);
		}
	}
	return removed;
}
