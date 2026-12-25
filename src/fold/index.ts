export { automaticFold } from "./automatic.ts";
export { pinFoldFrontier } from "./cache-pin.ts";
export {
	type ActiveFold,
	activeFolds,
	analyzeFolds,
	FoldAnalysis,
	type FoldAnalysisStats,
	type FoldEvent,
	type FoldInput,
	foldableSteps,
	type IndexRange,
	keptByFold,
	type Step,
} from "./folds.ts";
export { isFoldSummaryText } from "./message.ts";
export { outputsToPack } from "./pack.ts";
export {
	type FoldBalance,
	type FoldRequest,
	type PlannedFold,
	type PlannedUnfold,
	type PlanResult,
	planFold,
	planUnfold,
} from "./plan.ts";
export {
	FOLD_ENTRY_TYPE,
	FOLD_MESSAGE_TYPE,
	FOLD_REMINDER_TYPE,
	type FoldRecord,
	readFoldRecord,
	UNFOLD_ENTRY_TYPE,
	type UnfoldRecord,
} from "./records.ts";
export { reminder } from "./reminder.ts";
export { foldReplacements } from "./replacements.ts";
export { FOLD_SEARCH_LIMIT, type FoldHit, searchFolds } from "./search.ts";
export { foldStatus } from "./status.ts";
export { type ContextFoldHost, createContextFoldToolDefinition, type FoldEntryAppend } from "./tool.ts";
export { contextTokensSinceUsage, foldTokenCorrection } from "./usage.ts";
