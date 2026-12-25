import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/index.ts";
import { writeOutputFile } from "../tools/index.ts";
import type { FoldAnalysis } from "./folds.ts";
import { isPacked } from "./pack.ts";
import { findActiveFold, type PlannedFold, type PlannedUnfold, type PlanResult, planFold, planUnfold } from "./plan.ts";
import { foldedEntryText, saveFoldTranscript } from "./restore.ts";
import { searchFolds } from "./search.ts";
import { foldStatus } from "./status.ts";

const FOLD_WHEN =
	"Fold when a context reminder asks. On your own, fold only after a long stretch of finished tool work. " +
	"Supply a summary, omit from and to, and skip status. Never fold after every step.";
const FOLD_WITH_TOOLS = "You can send the fold with your next tool calls in the same reply, saving a request.";

const DESCRIPTION = `Manage your own context: fold finished work into a summary, restore it, or search inside folds.

Long tasks fill the context with tool output you no longer need verbatim: a search whose result you have used, a test run you have read, a dead end. Folding replaces such a stretch with a summary you write, which keeps the context small and the session going much longer. The original stays in the session and can be restored.

Actions:
- status: shows estimated context tokens, the default range, the steps available to fold, and active folds.
- fold: with \`summary\` alone, folds from the oldest unfolded step through the newest finished step. Use an explicit \`from\` to extend the preceding fold, or an explicit \`to\` to leave recent steps out. User messages in the range are preserved. A list of the folded results with their ids is added below your summary.
- read: returns one folded result by its \`entry_id\` from that list or from a search match. A long result is saved to a file instead. The fold stays in force and the prompt cache is preserved.
- restore_to_file: when you need exact content, save the transcript behind \`fold_id\` and use read or grep on the returned path. The fold stays in force and the prompt cache is preserved.
- unfold: restores the steps behind \`fold_id\` into the live context. This re-sends everything from the fold's start without the prompt cache unless the provider still has the restored prefix.
- search: finds \`query\` inside active folds.

Guidelines:
- ${FOLD_WHEN} ${FOLD_WITH_TOOLS}
- For your future self, keep the current goal and constraints, open work, decisions and reasons, paths with line numbers, exact identifiers and values, commands and outcomes, exact error strings and fixes, and lessons from dead ends. Omit narration, repeated reads, and logs whose results you have extracted.
- Preserve any output you still need verbatim. The step making the fold call stays in context.`;

const PROMPT_SNIPPET =
	"Fold when reminded or after a long finished stretch. Use a summary alone, skip status, and never fold after every step.";
const PROMPT_GUIDELINE = `Use context_fold to manage finished work. ${FOLD_WHEN} ${FOLD_WITH_TOOLS}`;

/** Characters of a folded result the `read` action returns directly; a longer one goes to a file. */
const READ_LENGTH = 16_384;

const contextFoldParameters = Type.Object({
	action: Type.String({
		enum: ["status", "fold", "read", "restore_to_file", "unfold", "search"],
		description: "What to do.",
	}),
	from: Type.Optional(Type.String({ description: "fold: start id. Defaults to the oldest unfolded step." })),
	to: Type.Optional(Type.String({ description: "fold: end id. Defaults to the newest finished step." })),
	summary: Type.Optional(
		Type.String({ description: "fold: what replaces the range; everything later steps need from it." }),
	),
	fold_id: Type.Optional(Type.String({ description: "restore_to_file or unfold: id of an active fold." })),
	entry_id: Type.Optional(Type.String({ description: "read: id of a folded result." })),
	query: Type.Optional(Type.String({ description: "search: text to look for inside folds, case-insensitive." })),
});

const recoverableParameters = Type.Object({
	...contextFoldParameters.properties,
	fold_id: Type.Optional(
		Type.String({ description: "restore_to_file: fold or pruned result id. unfold: active fold id." }),
	),
});

type ContextFoldParameters = Static<typeof contextFoldParameters>;

/** The custom entry a fold or unfold appends. */
export type FoldEntryAppend = PlannedFold | PlannedUnfold;

/** What the session runtime provides to the `context_fold` tool. */
export interface ContextFoldHost {
	prunedOutput?(id: string): string | undefined;
	/** The fold analysis of the committed active branch, brought up to date (see {@link FoldAnalysis.update}). */
	analysis(): FoldAnalysis;
	/** Estimated tokens of the live context. */
	contextTokens(): number;
	/** Stable across reopenings of the same journal. */
	sessionId: string;
	/**
	 * Validates and appends in one step, serialized with every other change to the session: reads the
	 * committed active branch, passes its up-to-date analysis to `decide`, and appends the custom entry `decide` returns as a child
	 * of the current leaf, with no other change in between. If `decide` throws, nothing is appended and the
	 * error propagates. If the write fails, the promise rejects and neither the journal nor the leaf changes.
	 * Resolves with the new entry's id and what `decide` returned. A successful append marks the context for
	 * a rebuild before the next request.
	 */
	appendAtomically<T extends FoldEntryAppend>(
		decide: (analysis: FoldAnalysis) => T,
	): Promise<{ entryId: string; appended: T }>;
}

type FoldAction =
	| { kind: "status" }
	| { kind: "fold"; from?: string; to?: string; summary: string }
	| { kind: "read"; entryId: string }
	| { kind: "restore_to_file"; foldId: string }
	| { kind: "unfold"; foldId: string }
	| { kind: "search"; query: string };

/** Missing and non-string values count as empty; every value is trimmed. */
function stringParam(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** An omitted or empty bound selects the default range. */
function optionalBound(value: unknown): string | undefined {
	const bound = stringParam(value);
	return bound === "" ? undefined : bound;
}

function required(params: Record<string, unknown>, key: string): string {
	const value = stringParam(params[key]);
	if (value === "") throw new Error(`${key} is required for this action`);
	return value;
}

/** The action a call names, or a thrown error with the exact text for the model. */
function parseAction(params: Record<string, unknown>): FoldAction {
	const action = stringParam(params.action);
	switch (action) {
		case "status":
			return { kind: "status" };
		case "fold":
			return {
				kind: "fold",
				from: optionalBound(params.from),
				to: optionalBound(params.to),
				summary: stringParam(params.summary),
			};
		case "read":
			return { kind: "read", entryId: required(params, "entry_id") };
		case "unfold":
			return { kind: "unfold", foldId: required(params, "fold_id") };
		case "restore_to_file":
			return { kind: "restore_to_file", foldId: required(params, "fold_id") };
		case "search":
			return { kind: "search", query: required(params, "query") };
		default:
			throw new Error(`unknown action \`${action}\`; use status, fold, read, restore_to_file, unfold or search`);
	}
}

function accepted<T>(result: PlanResult<T>): T {
	if (!result.ok) throw new Error(result.error);
	return result.plan;
}

function textResult(text: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined };
}

async function fold(host: ContextFoldHost, action: Extract<FoldAction, { kind: "fold" }>): Promise<string> {
	const { entryId, appended } = await host.appendAtomically((analysis) => accepted(planFold(analysis, action)));
	const { steps, foldedTokens } = appended.data;
	const done =
		`Folded ${steps} step(s), about ${foldedTokens} tokens, into fold ${entryId}. ` +
		`From your next request on, the summary stands in for them; unfold ${entryId} restores them.`;
	if (appended.extendsFoldId === undefined) return done;
	return (
		`${done} This extends fold ${appended.extendsFoldId}, so the context is rewritten from its start: ` +
		`about ${appended.rewrittenTokens} tokens after it, plus the new summary, are re-sent without the prompt cache.`
	);
}

async function unfold(host: ContextFoldHost, foldId: string): Promise<string> {
	const { appended } = await host.appendAtomically((analysis) => accepted(planUnfold(analysis, foldId)));
	return (
		`Unfolded ${foldId}. From your next request on, its steps are back in the context. ` +
		`The context is rewritten from the start of ${foldId}: up to about ${appended.rewrittenTokens} tokens are re-sent without the prompt cache, ` +
		`fewer if ${foldId} is only minutes old, because the provider may still hold the restored context from before it.`
	);
}

async function restoreToFile(host: ContextFoldHost, foldId: string): Promise<string> {
	const output = host.prunedOutput?.(foldId);
	if (output !== undefined) {
		const path = await writeOutputFile("notagent-lite-result", ".txt", output);
		return `Saved result ${foldId} to ${path}. Use read or grep on this path.`;
	}
	const analysis = host.analysis();
	const fold = accepted(findActiveFold(analysis, foldId));
	const path = await saveFoldTranscript(host.sessionId, analysis.branch, fold);
	return (
		`Saved the transcript of fold ${foldId} to ${path}. Use read or grep on this path. ` +
		"The fold stays in force and the prompt cache is preserved."
	);
}

async function readEntry(host: ContextFoldHost, entryId: string): Promise<string> {
	const analysis = host.analysis();
	const index = analysis.indexOf(entryId);
	const entry = index === undefined ? undefined : analysis.branch[index];
	const readable =
		index !== undefined && (analysis.foldContaining({ start: index, end: index }) || isPacked(analysis, index));
	if (!entry || !readable) {
		throw new Error(
			`${entryId} is not inside a fold in force. Use an id from the list below a fold's summary or from action "search".`,
		);
	}
	const text = foldedEntryText(analysis, entry);
	if (text.length <= READ_LENGTH) return text;
	const path = await writeOutputFile("notagent-lite-result", ".txt", text);
	return `Saved ${entryId} (${text.length} characters) to ${path}. Use read or grep on this path.`;
}

function search(host: ContextFoldHost, query: string): string {
	const hits = searchFolds(host.analysis(), query);
	if (hits.length === 0) return `No match for "${query}" inside the folds in force.`;
	const lines = hits.map((hit) => `- fold ${hit.foldId} (entry ${hit.entryId}): ${hit.snippet}`);
	return [`${hits.length} match(es) for "${query}":`, ...lines].join("\n");
}

async function run(host: ContextFoldHost, action: FoldAction): Promise<string> {
	switch (action.kind) {
		case "status":
			return foldStatus(host.analysis(), host.contextTokens());
		case "fold":
			return fold(host, action);
		case "read":
			return readEntry(host, action.entryId);
		case "unfold":
			return unfold(host, action.foldId);
		case "restore_to_file":
			return restoreToFile(host, action.foldId);
		case "search":
			return search(host, action.query);
	}
}

/**
 * The `context_fold` tool. Without a host (any session other than the main one) every call fails. Errors
 * reach the model as tool execution errors; a rejected call appends nothing.
 */
export function createContextFoldToolDefinition(host: ContextFoldHost | undefined, pruneOutputs = false) {
	return {
		name: "context_fold",
		label: "context fold",
		description: DESCRIPTION,
		promptSnippet: PROMPT_SNIPPET,
		promptGuidelines: [PROMPT_GUIDELINE],
		parameters: pruneOutputs ? recoverableParameters : contextFoldParameters,
		exposure: "model-only",
		async execute(toolCallId: string, params: ContextFoldParameters): Promise<AgentToolResult<undefined>> {
			if (host === undefined) throw new Error("context_fold is only available in the main session");
			return textResult(await run(host, parseAction(params)));
		},
	} satisfies ToolDefinition<typeof contextFoldParameters, undefined>;
}
