import type { Goal, GoalStatus } from "./state.ts";

export const GOAL_USAGE = "Usage: /goal [<objective>|clear|edit|pause|resume]";

/** The key of the goal's extension status. The interactive footer shows this status in its goal row. */
export const GOAL_STATUS_KEY = "goal";

export const goalLabels: Record<GoalStatus, string> = {
	active: "active",
	paused: "paused",
	blocked: "stalled",
	budget_limited: "limited by budget",
	complete: "complete",
};

export function formatDuration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h ${minutes % 60}m`;
	return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function formatTokens(value: number): string {
	if (value < 1_000) return String(Math.max(value, 0));
	const [divisor, suffix] =
		value >= 999_500_000_000
			? [1e12, "T"]
			: value >= 999_500_000
				? [1e9, "B"]
				: value >= 999_500
					? [1e6, "M"]
					: [1e3, "K"];
	const scaled = value / divisor;
	return Number(scaled.toFixed(scaled < 10 ? 2 : scaled < 100 ? 1 : 0)) + suffix;
}

export function goalSummary(goal: Goal): string {
	const hint =
		goal.status === "active"
			? ", /goal pause"
			: goal.status === "paused" || goal.status === "blocked"
				? ", /goal resume"
				: "";
	return [
		"Goal",
		`Status: ${goalLabels[goal.status]}`,
		`Objective: ${goal.objective}`,
		`Time used: ${formatDuration(goal.timeUsedSeconds)}`,
		`Tokens used: ${formatTokens(goal.tokensUsed)}`,
		...(goal.tokenBudget === undefined ? [] : [`Token budget: ${formatTokens(goal.tokenBudget)}`]),
		"",
		`Commands: /goal edit${hint}, /goal clear`,
	].join("\n");
}

export function goalNotice(goal: Goal): string {
	const time = goal.timeUsedSeconds ? ` Time: ${formatDuration(goal.timeUsedSeconds)}.` : "";
	const tokens =
		goal.tokenBudget === undefined
			? ""
			: ` Tokens: ${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)}.`;
	return `Goal ${goalLabels[goal.status]}\nObjective: ${goal.objective}${time}${tokens}`;
}

export function goalIndicator(goal: Goal): string {
	const time = formatDuration(goal.timeUsedSeconds);
	const used = formatTokens(goal.tokensUsed);
	const ratio = goal.tokenBudget === undefined ? undefined : `${used} / ${formatTokens(goal.tokenBudget)}`;
	switch (goal.status) {
		case "active":
			return `Pursuing goal (${ratio ?? time})`;
		case "paused":
			return "Goal paused (/goal resume)";
		case "blocked":
			return "Goal stalled (/goal resume)";
		case "budget_limited":
			return ratio ? `Goal unmet (${ratio} tokens)` : "Goal abandoned";
		case "complete":
			return `Goal achieved (${ratio ? `${used} tokens` : time})`;
	}
}
