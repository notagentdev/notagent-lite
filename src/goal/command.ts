import type { ExtensionContext } from "../extensions/index.ts";
import { GOAL_USAGE, goalNotice, goalSummary } from "./display.ts";
import { materializeObjective, readObjectiveFile, removeObjectiveFile } from "./files.ts";
import { type Goal, type GoalEntry, newGoal } from "./state.ts";

export interface GoalDialog {
	title: string;
	subtitle: string;
	choices: readonly { label: string; description: string }[];
}

export type GoalEditor = (context: ExtensionContext, prefill?: string) => Promise<string | undefined>;

export type GoalSelect = (context: ExtensionContext, dialog: GoalDialog) => Promise<string | undefined>;

const replaceChoices = [
	{ label: "Replace current goal", description: "Set the new objective and start it now" },
	{ label: "Cancel", description: "Keep the current goal" },
];
const resumeChoices = [
	{ label: "Resume goal", description: "Mark it active and continue when idle" },
	{ label: "Leave paused", description: "Keep it paused; use /goal resume later" },
];

export const defaultGoalSelect: GoalSelect = async (ctx, { title, choices }) => {
	const options = choices.map(({ label, description }) => `${label} · ${description}`);
	const selected = await ctx.ui.select(title, options);
	return choices.find((choice, index) => options[index] === selected)?.label;
};

export const GOAL_COMMANDS = ["clear", "edit", "pause", "resume"];

export interface GoalCommandState {
	current(): GoalEntry | undefined;
	live(): Goal | undefined;
	clear(ctx: ExtensionContext): Promise<void>;
	changeStatus(status: "active" | "paused"): Goal;
	replace(entry: GoalEntry, ctx: ExtensionContext): Promise<void>;
	edit(entry: GoalEntry, ctx: ExtensionContext): Promise<void>;
	continueIfIdle(ctx: ExtensionContext): void;
	epoch(): number;
}

export function createGoalCommand(state: GoalCommandState, agentDir: string, select: GoalSelect, editor: GoalEditor) {
	const confirmStatus = (status: "active" | "paused", ctx: ExtensionContext) => {
		const current = state.current();
		if (!current) {
			ctx.ui.notify(
				`Failed to update thread goal: cannot update goal for thread ${ctx.sessionManager.getSessionId()}: no goal exists`,
				"error",
			);
			return;
		}
		if (current.goal.status === "complete") {
			ctx.ui.notify("The goal is already complete. Use /goal edit to continue it or /goal <objective> for a new one.");
			return;
		}
		const goal = state.changeStatus(status);
		ctx.ui.notify(goalNotice(goal));
		state.continueIfIdle(ctx);
	};

	const restored = async (ctx: ExtensionContext) => {
		const before = state.current();
		if (ctx.mode !== "tui" || !before || !["paused", "blocked"].includes(before.goal.status)) return;
		const epoch = state.epoch();
		const selected = await select(ctx, {
			title: "Resume paused goal?",
			subtitle: `Goal: ${before.goal.objective}`,
			choices: resumeChoices,
		});
		if (selected === "Resume goal" && epoch === state.epoch() && state.current() === before)
			confirmStatus("active", ctx);
	};

	const handler = async (args: string, ctx: ExtensionContext) => {
		if (ctx.mode === "print" || ctx.mode === "json")
			throw new Error("/goal is unavailable in print and JSON modes. Use interactive or RPC mode.");
		const input = args.trim();
		const subcommand = input.toLowerCase();
		const before = state.current();
		if (!input) {
			const goal = state.live();
			ctx.ui.notify(goal ? goalSummary(goal) : `${GOAL_USAGE}\nNo goal is currently set.`);
			return;
		}
		if (subcommand === "clear") {
			if (!before) {
				ctx.ui.notify("No goal to clear\nThis thread does not currently have a goal.");
				return;
			}
			await state.clear(ctx);
			ctx.ui.notify("Goal cleared");
			return;
		}
		if (subcommand === "pause" || subcommand === "resume") {
			confirmStatus(subcommand === "pause" ? "paused" : "active", ctx);
			return;
		}

		const editing = subcommand === "edit";
		const epoch = state.epoch();
		const stillCurrent = () => {
			const current = state.current();
			return (
				epoch === state.epoch() &&
				current?.goal.id === before?.goal.id &&
				current?.goal.objective === before?.goal.objective
			);
		};
		if (editing && !before) {
			ctx.ui.notify("No goal is currently set.", "error");
			ctx.ui.notify(`${GOAL_USAGE}\nCreate a goal before editing it.`);
			return;
		}
		if (!editing && before && before.goal.status !== "complete") {
			const preview = [...input];
			const selected = await select(ctx, {
				title: "Replace goal?",
				subtitle: `New objective: ${preview.length > 200 ? `${preview.slice(0, 199).join("")}…` : input}`,
				choices: replaceChoices,
			});
			if (selected !== "Replace current goal" || !stillCurrent()) return;
		}
		try {
			const prefill = before?.file && editing ? await readObjectiveFile(before.file, agentDir) : before?.goal.objective;
			if (!stillCurrent()) return;
			const objective = editing ? await editor(ctx, prefill) : input;
			if (objective === undefined || !stillCurrent()) return;
			const materialized =
				editing && before && objective.trim() === (before.file?.text ?? before.goal.objective)
					? { objective: before.goal.objective, file: before.file }
					: await materializeObjective(objective, agentDir);
			if (!stillCurrent()) {
				if (materialized.file && materialized.file !== before?.file)
					await removeObjectiveFile(materialized.file, agentDir);
				return;
			}
			const current = state.current();
			if (editing && current) {
				await state.edit(
					{ ...current, goal: { ...current.goal, objective: materialized.objective }, file: materialized.file },
					ctx,
				);
			} else {
				await state.replace(newGoal(materialized.objective, undefined, materialized.file), ctx);
			}
			if (epoch !== state.epoch()) return;
			const goal = state.live();
			if (goal) ctx.ui.notify(goalNotice(goal));
			state.continueIfIdle(ctx);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	};

	return { handler, restored };
}

export function editedStatus(status: Goal["status"]): Goal["status"] {
	return status === "complete" || status === "budget_limited" ? "active" : status;
}
