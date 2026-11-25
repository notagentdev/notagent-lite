import type {
	AnyModel,
	ClassifierContext,
	ClassifierQuestion,
	ImageContent,
	ImagesContext,
	JsonObject,
	JsonValue,
	ModelType,
	ModelTypeMap,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { ERROR_PREVIEW_CHARS, truncateText } from "./output.ts";
import { CODEMODE_DOCS_PATH, type CodemodeModelRuntime, type CodemodeNestedCall } from "./tool.ts";

const MAX_CONCURRENT_MODEL_CALLS = 4;
const MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

function toModelType(value: unknown): ModelType {
	if (value === "chat" || value === "image" || value === "classifier") return value;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because models.json headers can carry credentials. */
function toModelInfo(model: AnyModel): Record<string, unknown> {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return info;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (!isObject(context)) throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	const { state, images, questions } = context;
	if (!isObject(state) || !isJsonObject(state))
		throw fail(`context.state must be an object, got ${describeValue(state)}`);
	if (images !== undefined && (!Array.isArray(images) || !images.every(isImage))) {
		throw fail("context.images must be an array of image blocks");
	}
	if (!isObject(questions) || Object.keys(questions).length === 0) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const checked = Object.fromEntries(
		Object.entries(questions).map(([id, question]) => {
			const parsed = parseQuestion(question);
			if (!parsed) throw fail(`context.questions.${id} must have a valid type, instructions, and criteria`);
			return [id, parsed];
		}),
	);
	return { state, images, questions: checked };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonObject(value: Record<string, unknown>): value is JsonObject {
	return Object.values(value).every(isJsonValue);
}

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number")
		return true;
	if (Array.isArray(value)) return value.every(isJsonValue);
	return isObject(value) && isJsonObject(value);
}

function isImage(value: unknown): value is ImageContent {
	return (
		isObject(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
	);
}

function isText(value: unknown): value is TextContent {
	return isObject(value) && value.type === "text" && typeof value.text === "string";
}

function parseQuestion(value: unknown): ClassifierQuestion | undefined {
	if (!isObject(value) || typeof value.instructions !== "string") return undefined;
	const { type, instructions, criteria } = value;
	const isString = (item: unknown): item is string => typeof item === "string";
	if (type === "score" && Array.isArray(criteria) && criteria.length && criteria.every(isString)) {
		return { type, instructions, criteria };
	}
	if (!isObject(criteria)) return undefined;
	if (type === "choice") {
		const entries = Object.entries(criteria).flatMap(([key, value]) =>
			isString(value) ? [[key, value] as const] : [],
		);
		if (entries.length && entries.length === Object.keys(criteria).length) {
			return { type, instructions, criteria: Object.fromEntries(entries) };
		}
	}
	if (type === "bool" && isString(criteria.true) && isString(criteria.false)) {
		return { type, instructions, criteria: { true: criteria.true, false: criteria.false } };
	}
	return undefined;
}

function checkImagesContext(context: unknown): ImagesContext {
	const input = isObject(context) ? context.input : undefined;
	if (!Array.isArray(input) || !input.length || !input.every((item) => isText(item) || isImage(item))) {
		throw new Error(
			`models.generateImages() expects a context with a non-empty input array of text or image blocks. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	}
	return { input };
}

/** The fields of `ClassifierResult` and `AssistantImages` that a nested call row reports. */
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: Usage;
}

/** Runs at most `limit` calls at once, in call order. */
function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (run) => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		else active++;
		try {
			return await run();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

/**
 * `models.*` for scripts: the model registry methods documented in docs/codemode.md.
 * Classifier and image calls appear as nested call rows so the renderer shows them, and their usage
 * goes to `addUsage`. Rows show only the model, never prompts or image data.
 */
export function createModelGlobals(
	models: CodemodeModelRuntime,
	toolCallId: string,
	addCall: (call: CodemodeNestedCall) => void,
	publish: () => void,
	addUsage: (usage: Usage) => void,
	addGeneratedImages: (count: number) => void,
): CodemodeTool[] {
	const limit = createLimiter(MAX_CONCURRENT_MODEL_CALLS);
	let callCount = 0;

	/**
	 * Resolve the script's model by provider and id only, check the context, then run the call as a
	 * nested call row. A script-supplied baseUrl or headers must never receive the credentials.
	 */
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[model, context]: unknown[],
		checkContext: (context: unknown) => TContext,
		signal: AbortSignal,
		run: (resolved: ModelTypeMap[TType], context: TContext) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		const given = isObject(model) ? model : undefined;
		if (typeof given?.provider !== "string" || typeof given.id !== "string") {
			// undefined arrives as null: spread arguments cross the sandbox as a JSON array.
			const undefinedHint =
				model === undefined || model === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
			);
		}
		const provider = given.provider;
		const id = given.id;
		const ref = `${provider}/${id}`;
		const resolved = models.getModelOfType(type, provider, id);
		if (!resolved) {
			const actualType = MODEL_TYPES.find(
				(other) => other !== type && models.getModelOfType(other, provider, id) !== undefined,
			);
			throw new Error(
				actualType
					? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${ref}". ${listHint}`,
			);
		}
		const checked = checkContext(context);

		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${name}/${++callCount}`,
			name,
			args: `${resolved.provider}/${resolved.id}`,
			status: "running",
		};
		addCall(record);
		const startedAt = performance.now();
		try {
			const result = await limit(() => {
				signal.throwIfAborted();
				return run(resolved, checked);
			});
			record.status = result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error";
			if (result.errorMessage) record.error = truncateText(result.errorMessage, ERROR_PREVIEW_CHARS);
			if (result.usage) {
				record.cost = result.usage.cost.total;
				addUsage(result.usage);
			}
			return result;
		} catch (error) {
			record.status = signal.aborted ? "cancelled" : "error";
			record.error = truncateText(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
			throw error;
		} finally {
			record.durationMs = performance.now() - startedAt;
			publish();
		}
	};
	const implementations: Record<string, CodemodeTool["execute"]> = {
		"models.getModelsOfType": (args) => {
			const [type, provider] = args as unknown[];
			return models.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo);
		},
		"models.getAvailableOfType": async (args, { signal }) => {
			const [type, provider] = args as unknown[];
			const available = await models.getAvailableOfType(toModelType(type), toProvider(provider), { signal });
			return available.map(toModelInfo);
		},
		"models.getModelOfType": (args) => {
			const [type, provider, id] = args as unknown[];
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new Error(
					`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
				);
			}
			const model = models.getModelOfType(toModelType(type), provider, id);
			return model === undefined ? undefined : toModelInfo(model);
		},
		"models.classify": (args, { signal }) =>
			runModelCall(
				"models.classify",
				"classifier",
				args as unknown[],
				checkClassifierContext,
				signal,
				(resolved, context) => models.classify(resolved, context, { signal }),
			),
		"models.generateImages": (args, { signal }) =>
			runModelCall(
				"models.generateImages",
				"image",
				args as unknown[],
				checkImagesContext,
				signal,
				async (resolved, context) => {
					const result = await models.generateImages(resolved, context, { signal });
					addGeneratedImages(result.output.filter((block) => block.type === "image").length);
					return result;
				},
			),
	};
	return Object.entries(implementations).map(([name, execute]) => ({ name, spread: true, execute }));
}
