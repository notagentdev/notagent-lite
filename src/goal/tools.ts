import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../extensions/index.ts";
import { type Goal, type GoalEntry, MAX_OBJECTIVE, newGoal, remainingTokens } from "./state.ts";
import {
	ALREADY_COMPLETE,
	BAD_STATUS,
	BUDGET,
	CREATE,
	GET,
	NO_GOAL,
	OBJECTIVE,
	REPORT,
	STATUS,
	UNFINISHED,
	UPDATE,
} from "./tool-text.ts";

export const GOAL_TOOLS = ["get_goal", "create_goal", "update_goal"] as const;

const objectOptions = { additionalProperties: false };
const getParameters = Type.Object({}, { ...objectOptions, required: [] });
const createParameters = Type.Object(
	{
		objective: Type.String({ description: OBJECTIVE }),
		token_budget: Type.Optional(Type.Integer({ description: BUDGET })),
	},
	objectOptions,
);
const statuses = ["complete", "blocked", "paused"] as const;
type UpdateStatus = (typeof statuses)[number];
const updateParameters = Type.Object(
	{ status: Type.Enum([...statuses], { type: "string", description: STATUS }) },
	objectOptions,
);

function isUpdateStatus(status: unknown): status is UpdateStatus {
	return statuses.some((value) => value === status);
}

interface GoalToolsState {
	current(): GoalEntry | undefined;
	replace(entry: GoalEntry, ctx: ExtensionContext): Promise<void>;
	changeStatus(status: UpdateStatus): Goal;
}

function result(goal: Goal | null, report = false) {
	const response = {
		goal,
		remainingTokens: goal ? remainingTokens(goal) : null,
		completionBudgetReport:
			report && goal?.status === "complete" && (goal.tokenBudget !== undefined || goal.timeUsedSeconds > 0)
				? REPORT
				: null,
	};
	return { content: [{ type: "text" as const, text: JSON.stringify(response) }], details: response };
}

export function registerGoalTools(pi: ExtensionAPI, state: GoalToolsState): void {
	pi.registerTool({
		name: GOAL_TOOLS[0],
		label: "Goal",
		description: GET,
		exposure: "model-only",
		executionMode: "parallel",
		parameters: getParameters,
		execute: async () => result(state.current()?.goal ?? null),
	});
	pi.registerTool({
		name: GOAL_TOOLS[1],
		label: "Goal",
		description: CREATE,
		exposure: "model-only",
		executionMode: "sequential",
		parameters: createParameters,
		execute: async (id, { objective, token_budget: budget }, signal, onUpdate, ctx) => {
			const trimmed = objective.trim();
			if (!trimmed) throw new Error("goal objective must not be empty");
			if ([...trimmed].length > MAX_OBJECTIVE) throw new Error("goal objective must be at most 4000 characters");
			if (budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0))
				throw new Error("goal budgets must be positive when provided");
			const existing = state.current();
			if (existing && existing.goal.status !== "complete") throw new Error(UNFINISHED);
			const entry = newGoal(trimmed, budget);
			await state.replace(entry, ctx);
			return result(entry.goal);
		},
	});
	pi.registerTool({
		name: GOAL_TOOLS[2],
		label: "Goal",
		description: UPDATE,
		exposure: "model-only",
		executionMode: "sequential",
		parameters: updateParameters,
		prepareArguments: (args) => {
			if (typeof args === "object" && args !== null && "status" in args) {
				if (!isUpdateStatus(args.status)) throw new Error(BAD_STATUS);
				return { ...args, status: args.status };
			}
			throw new Error("missing field `status`");
		},
		execute: async (id, { status }) => {
			const current = state.current();
			if (!current) throw new Error(NO_GOAL);
			if (current.goal.status === "complete" && status !== "complete") throw new Error(ALREADY_COMPLETE);
			const goal = state.changeStatus(status);
			return result(goal, status === "complete");
		},
	});
}
