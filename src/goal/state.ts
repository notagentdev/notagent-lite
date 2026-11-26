import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { SessionEntry } from "../session/index.ts";

export const GOAL_ENTRY = "notagent-lite.goal";
export const MAX_OBJECTIVE = 4_000;

const statusSchema = Type.Enum(["active", "paused", "blocked", "budget_limited", "complete"] as const);
export type GoalStatus = Static<typeof statusSchema>;

export interface Goal {
	id: string;
	objective: string;
	status: GoalStatus;
	tokenBudget?: number;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
}

export interface ObjectiveFile {
	path: string;
	text: string;
}

export interface GoalEntry {
	goal: Goal;
	elapsedMs: number;
	file?: ObjectiveFile;
}

export function timestamp(): number {
	return Math.floor(Date.now() / 1000);
}

export function newGoal(objective: string, tokenBudget?: number, file?: ObjectiveFile): GoalEntry {
	const now = timestamp();
	return {
		goal: {
			id: randomUUID(),
			objective,
			status: "active",
			...(tokenBudget === undefined ? {} : { tokenBudget }),
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
		elapsedMs: 0,
		file,
	};
}

export function statusWithBudget(goal: Goal, status: GoalStatus): GoalStatus {
	if (goal.status === "budget_limited" && (status === "paused" || status === "blocked")) return "budget_limited";
	if (status === "active" && goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget)
		return "budget_limited";
	return status;
}

export function remainingTokens(goal: Goal): number | null {
	return goal.tokenBudget === undefined ? null : Math.max(goal.tokenBudget - goal.tokensUsed, 0);
}

const closed = { additionalProperties: false };
const nonnegative = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const text = Type.String({ minLength: 1 });
const progressFields = {
	id: text,
	status: statusSchema,
	tokensUsed: nonnegative,
	elapsedMs: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	updatedAt: nonnegative,
};
const objectiveFields = {
	objective: text,
	file: Type.Optional(Type.Object({ path: text, text }, closed)),
};
const creationSchema = Type.Object(
	{
		...progressFields,
		...objectiveFields,
		createdAt: nonnegative,
		tokenBudget: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	},
	closed,
);
const editSchema = Type.Object({ ...progressFields, ...objectiveFields }, closed);
const progressSchema = Type.Object(progressFields, closed);
type GoalJournalEntry = Static<typeof creationSchema> | Static<typeof editSchema> | Static<typeof progressSchema>;

export function goalJournalEntry(next: GoalEntry, previous?: GoalEntry): GoalJournalEntry {
	const { id, status, tokensUsed, updatedAt, objective, createdAt, tokenBudget } = next.goal;
	const progress = { id, status, tokensUsed, elapsedMs: next.elapsedMs, updatedAt };
	const fields = { objective, ...(next.file ? { file: next.file } : {}) };
	if (id !== previous?.goal.id)
		return { ...progress, ...fields, createdAt, ...(tokenBudget === undefined ? {} : { tokenBudget }) };
	if (objective !== previous.goal.objective || next.file?.text !== previous.file?.text)
		return { ...progress, ...fields };
	return progress;
}

export function readGoal(branch: readonly SessionEntry[]): GoalEntry | undefined {
	let current: GoalEntry | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY) continue;
		const { data } = entry;
		const invalid = () => new Error(`Invalid goal journal entry ${entry.id}`);
		if (data === null) {
			current = undefined;
			continue;
		}

		const creation = Check(creationSchema, data) ? data : undefined;
		const edit = !creation && Check(editSchema, data) ? data : undefined;
		const progress = creation ?? edit ?? (Check(progressSchema, data) ? data : undefined);
		if (!progress || (!creation && progress.id !== current?.goal.id)) throw invalid();
		const { id, status, tokensUsed, elapsedMs, updatedAt } = progress;
		const objectiveChange = creation ?? edit;
		const createdAt = creation?.createdAt ?? current?.goal.createdAt;
		const tokenBudget = creation ? creation.tokenBudget : current?.goal.tokenBudget;
		const objective = objectiveChange?.objective ?? current?.goal.objective;
		if (objective === undefined || createdAt === undefined) throw invalid();
		current = {
			goal: {
				id,
				status,
				tokensUsed,
				updatedAt,
				createdAt,
				objective,
				...(tokenBudget === undefined ? {} : { tokenBudget }),
				timeUsedSeconds: Math.floor(elapsedMs / 1_000),
			},
			elapsedMs,
			file: objectiveChange ? objectiveChange.file : current?.file,
		};
	}
	return current;
}
