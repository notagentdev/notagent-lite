import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/index.ts";
import type { FoldAnalysis } from "./folds.ts";
import { type PlannedFold, type PlannedUnfold, type PlanResult, planFold, planUnfold } from "./plan.ts";
import { searchFolds } from "./search.ts";
import { type ContextFill, foldStatus } from "./status.ts";

const DESCRIPTION = `Manage your own context: fold finished work into a summary, restore it, or search inside folds.

Long tasks fill the context with tool output you no longer need verbatim: a search whose result you have used, a test run you have read, a dead end. Folding replaces such a stretch with a summary you write, which keeps the context small and the session going much longer. The original stays in the session; nothing is deleted.

Actions:
- status: shows how full the context is, the steps you can fold (each with an id, its size and a preview), where the next fold starts, and the folds in force.
- fold: replaces the steps from \`from\` to \`to\` (step or fold ids from status) with \`summary\`. \`from\` must be the oldest unfolded step, or the fold right before it to extend that fold. The user's messages inside the range are kept as they are.
- unfold: restores the steps behind \`fold_id\` when you need their exact content again.
- search: finds \`query\` inside the folded steps, so you can decide whether to unfold.

Guidelines:
- Folds go in order and should be few and large: each fold re-sends everything after its start without the prompt cache, so one fold over a long finished stretch is far cheaper than many small ones. Fold when a reminder asks, or when a large stretch of finished work is behind you, not after every step.
- Write the summary for yourself later: decisions and their reasons, file paths, exact identifiers, commands and their outcome, errors and how they were resolved, what is still open. Leave out narration.
- Do not fold work you are still in the middle of, or output you will need to quote exactly; the newest step can never be folded.`;

const PROMPT_SNIPPET = "Fold finished work into your own summaries to keep the context small";
const PROMPT_GUIDELINE =
	"When a context reminder arrives, or a long stretch of finished tool work is behind you, fold it with context_fold in one piece, starting at the oldest unfolded step, with a summary that keeps every detail you still need. Do not fold after every step: each fold costs prompt cache.";

const contextFoldParameters = Type.Object({
	action: Type.String({ enum: ["status", "fold", "unfold", "search"], description: "What to do." }),
	from: Type.Optional(Type.String({ description: "fold: id of the oldest step or fold to include." })),
	to: Type.Optional(Type.String({ description: "fold: id of the newest step or fold to include." })),
	summary: Type.Optional(
		Type.String({ description: "fold: what replaces the range; everything later steps need from it." }),
	),
	fold_id: Type.Optional(Type.String({ description: "unfold: id of the fold to restore." })),
	query: Type.Optional(Type.String({ description: "search: text to look for inside folds, case-insensitive." })),
});

type ContextFoldParameters = Static<typeof contextFoldParameters>;

/** The custom entry a fold or unfold appends. */
export type FoldEntryAppend = PlannedFold | PlannedUnfold;

/** What the session runtime provides to the `context_fold` tool. */
export interface ContextFoldHost {
	/** The fold analysis of the committed active branch, brought up to date (see {@link FoldAnalysis.update}). */
	analysis(): FoldAnalysis;
	/** Estimated tokens of the live context and the model's context window (0 = unknown). */
	contextFill(): ContextFill;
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
	| { kind: "fold"; from: string; to: string; summary: string }
	| { kind: "unfold"; foldId: string }
	| { kind: "search"; query: string };

/** Missing and non-string values count as empty; every value is trimmed. */
function stringParam(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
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
				from: required(params, "from"),
				to: required(params, "to"),
				summary: required(params, "summary"),
			};
		case "unfold":
			return { kind: "unfold", foldId: required(params, "fold_id") };
		case "search":
			return { kind: "search", query: required(params, "query") };
		default:
			throw new Error(`unknown action \`${action}\`; use status, fold, unfold or search`);
	}
}

function accepted<T>(result: PlanResult<T>): T {
	if (!result.ok) throw new Error(result.error);
	return result.plan;
}

function textResult(text: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined };
}

async function fold(host: ContextFoldHost, from: string, to: string, summary: string): Promise<string> {
	const { entryId, appended } = await host.appendAtomically((analysis) =>
		accepted(planFold(analysis, { from, to, summary })),
	);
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

function search(host: ContextFoldHost, query: string): string {
	const hits = searchFolds(host.analysis(), query);
	if (hits.length === 0) return `No match for "${query}" inside the folds in force.`;
	const lines = hits.map((hit) => `- fold ${hit.foldId} (entry ${hit.entryId}): ${hit.snippet}`);
	return [`${hits.length} match(es) for "${query}":`, ...lines].join("\n");
}

async function run(host: ContextFoldHost, action: FoldAction): Promise<string> {
	switch (action.kind) {
		case "status":
			return foldStatus(host.analysis(), host.contextFill());
		case "fold":
			return fold(host, action.from, action.to, action.summary);
		case "unfold":
			return unfold(host, action.foldId);
		case "search":
			return search(host, action.query);
	}
}

/**
 * The `context_fold` tool. Without a host (any session other than the main one) every call fails. Errors
 * reach the model as tool execution errors; a rejected call appends nothing.
 */
export function createContextFoldToolDefinition(host: ContextFoldHost | undefined) {
	return {
		name: "context_fold",
		label: "context fold",
		description: DESCRIPTION,
		promptSnippet: PROMPT_SNIPPET,
		promptGuidelines: [PROMPT_GUIDELINE],
		parameters: contextFoldParameters,
		async execute(toolCallId: string, params: ContextFoldParameters): Promise<AgentToolResult<undefined>> {
			if (host === undefined) throw new Error("context_fold is only available in the main session");
			return textResult(await run(host, parseAction(params)));
		},
	} satisfies ToolDefinition<typeof contextFoldParameters, undefined>;
}
