import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionFactory, MessageRenderer, ToolRendererResolver } from "../extensions/index.ts";
import {
	createGoalCommand,
	defaultGoalSelect,
	editedStatus,
	GOAL_COMMANDS,
	type GoalEditor,
	type GoalSelect,
} from "./command.ts";
import { GOAL_STATUS_KEY, goalIndicator } from "./display.ts";
import { removeObjectiveFile, restoreObjectiveFile } from "./files.ts";
import { GOAL_MESSAGE_LABELS, goalMessage } from "./messages.ts";
import {
	GOAL_ENTRY,
	type Goal,
	type GoalEntry,
	type GoalStatus,
	goalJournalEntry,
	readGoal,
	statusWithBudget,
	timestamp,
} from "./state.ts";
import { registerGoalTools } from "./tools.ts";

export { GOAL_STATUS_KEY } from "./display.ts";
export { GOAL_MESSAGE_LABELS, type GoalMessageKind } from "./messages.ts";
export type { Goal, GoalStatus } from "./state.ts";
export { GOAL_TOOLS } from "./tools.ts";

export interface GoalExtensionOptions {
	agentDir: string;
	select?: GoalSelect;
	editor?: GoalEditor;
	messageRenderer?: MessageRenderer;
	toolRenderer?: ToolRendererResolver;
}

export function goalTokenUsage(usage: Pick<Usage, "input" | "output" | "cacheWrite">): number {
	return usage.input + usage.cacheWrite + usage.output;
}

export function createGoalExtension(options: GoalExtensionOptions): ExtensionFactory {
	return (pi) => {
		let entry: GoalEntry | undefined;
		let journaled: GoalEntry | undefined;
		let continuation: AbortController | undefined;
		let epoch = 0;
		let running = false;
		let startedAt: number | undefined;
		let automatic = false;
		let progress: { tool: boolean; text: string; thinking: string } | undefined;
		// Track only a short cycle. Long text-only jobs must be able to keep making progress.
		const recent: string[] = [];
		let idleRuns = 0;
		let interval: NodeJS.Timeout | undefined;
		let statusText: string | undefined;
		let ui: ExtensionContext["ui"] | undefined;

		const live = (): Goal | undefined =>
			entry && {
				...entry.goal,
				timeUsedSeconds: Math.floor(
					(entry.elapsedMs + (startedAt === undefined ? 0 : performance.now() - startedAt)) / 1_000,
				),
			};
		const paint = () => {
			const goal = live();
			const text = goal ? goalIndicator(goal) : undefined;
			if (statusText === text) return;
			statusText = text;
			ui?.setStatus(GOAL_STATUS_KEY, text);
		};
		const updateClock = () => {
			const counting = running && entry?.goal.status === "active";
			if (counting) startedAt ??= performance.now();
			else startedAt = undefined;
			if (counting && ui && entry?.goal.tokenBudget === undefined) interval ??= setInterval(paint, 250).unref();
			else if (interval) {
				clearInterval(interval);
				interval = undefined;
			}
			paint();
		};
		const resetProgress = () => {
			progress = undefined;
			recent.length = 0;
			idleRuns = 0;
			automatic = false;
		};
		const cancelContinuation = () => {
			continuation?.abort();
			continuation = undefined;
		};
		const journal = () => {
			if (entry === journaled) return;
			if (
				entry &&
				journaled &&
				entry.goal.id === journaled.goal.id &&
				entry.goal.status === journaled.goal.status &&
				entry.goal.objective === journaled.goal.objective &&
				entry.file?.text === journaled.file?.text &&
				entry.goal.tokensUsed === journaled.goal.tokensUsed &&
				entry.goal.timeUsedSeconds === journaled.goal.timeUsedSeconds
			)
				return;
			pi.appendEntry(GOAL_ENTRY, entry ? goalJournalEntry(entry, journaled) : null);
			journaled = entry;
		};
		const save = (next?: GoalEntry) => {
			cancelContinuation();
			resetProgress();
			entry = next;
			journal();
			updateClock();
		};
		const account = (tokens = 0) => {
			if (!entry || (entry.goal.status !== "active" && entry.goal.status !== "budget_limited")) return;
			const now = performance.now();
			const elapsedMs = entry.elapsedMs + (startedAt === undefined ? 0 : now - startedAt);
			if (!tokens && elapsedMs === entry.elapsedMs) return;
			if (startedAt !== undefined) startedAt = now;
			const goal = {
				...entry.goal,
				tokensUsed: entry.goal.tokensUsed + tokens,
				timeUsedSeconds: Math.floor(elapsedMs / 1_000),
				updatedAt: timestamp(),
			};
			entry = { ...entry, goal, elapsedMs };
			paint();
		};
		const changeStatus = (status: GoalStatus, finalError = false): Goal => {
			account();
			if (!entry) throw new Error("cannot update goal because this thread has no goal");
			journal();
			const goal = { ...entry.goal, status: finalError ? status : statusWithBudget(entry.goal, status) };
			if (goal.status !== entry.goal.status) goal.updatedAt = timestamp();
			save({ ...entry, goal });
			return goal;
		};
		const accountResponse = (message: AssistantMessage) => {
			account(goalTokenUsage(message.usage));
			const goal = entry?.goal;
			if (goal?.status !== "active" || statusWithBudget(goal, "active") !== "budget_limited") return;
			const limited = changeStatus("budget_limited");
			const updatesGoal = message.content.some((part) => part.type === "toolCall" && part.name === "update_goal");
			if (!updatesGoal) pi.sendMessage(goalMessage("budget", limited), { deliverAs: "beforeNextRequest" });
		};
		const cleanup = async (previous: GoalEntry | undefined, ctx: ExtensionContext) => {
			if (!previous?.file || previous.file.path === entry?.file?.path) return;
			try {
				await removeObjectiveFile(previous.file, options.agentDir);
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		};
		const replace = async (next: GoalEntry | undefined, ctx: ExtensionContext) => {
			const previous = entry;
			startedAt = undefined;
			save(next);
			await cleanup(previous, ctx);
		};
		const continueIfIdle = (ctx: ExtensionContext) => {
			if (entry?.goal.status !== "active" || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
			cancelContinuation();
			continuation = new AbortController();
			pi.sendMessage(goalMessage("continued", entry.goal), { triggerTurn: true, onlyIfIdle: continuation.signal });
		};
		const command = createGoalCommand(
			{
				current: () => entry,
				live,
				clear: (ctx) => replace(undefined, ctx),
				changeStatus,
				replace,
				edit: async (next, ctx) => {
					account();
					const previous = entry;
					if (!previous) throw new Error("No goal is currently set.");
					const goal: Goal = {
						...previous.goal,
						objective: next.goal.objective,
						status: statusWithBudget(previous.goal, editedStatus(previous.goal.status)),
						updatedAt: timestamp(),
					};
					const objectiveChanged =
						goal.objective !== previous.goal.objective || next.file?.text !== previous.file?.text;
					if (goal.status !== previous.goal.status) journal();
					save({ ...previous, goal, file: next.file });
					if (objectiveChanged && goal.status === "active" && running)
						pi.sendMessage(goalMessage("edited", goal), { deliverAs: "beforeNextRequest" });
					await cleanup(previous, ctx);
				},
				continueIfIdle,
				epoch: () => epoch,
			},
			options.agentDir,
			options.select ?? defaultGoalSelect,
			options.editor ?? ((ctx, prefill) => ctx.ui.editor("Edit goal\nType a goal objective and press Enter", prefill)),
		);

		registerGoalTools(pi, {
			current: () => entry,
			replace: (next, ctx) => replace(next, ctx),
			changeStatus,
		});
		pi.registerCommand("goal", {
			description: "set or view the goal for a long-running task",
			getArgumentCompletions: (prefix) =>
				GOAL_COMMANDS.filter((value) => value.startsWith(prefix.trimStart().toLowerCase())).map((value) => ({
					value,
					label: value,
				})),
			handler: command.handler,
		});
		for (const kind of Object.keys(GOAL_MESSAGE_LABELS)) {
			if (options.messageRenderer) pi.registerMessageRenderer(`goal:${kind}`, options.messageRenderer);
		}
		if (options.toolRenderer) pi.registerToolRenderer(options.toolRenderer);

		const restore = async (ctx: ExtensionContext) => {
			epoch++;
			cancelContinuation();
			running = false;
			resetProgress();
			ui = ctx.mode === "tui" ? ctx.ui : undefined;
			entry = undefined;
			journaled = undefined;
			try {
				entry = readGoal(ctx.sessionManager.getBranch());
				journaled = entry;
			} finally {
				updateClock();
			}
			if (entry?.file) await restoreObjectiveFile(entry.file, options.agentDir);
		};
		pi.on("session_start", async (event, ctx) => {
			await restore(ctx);
			if (event.reason === "startup" || event.reason === "resume")
				void command.restored(ctx).catch((error: unknown) => ctx.ui.notify(String(error), "error"));
		});
		pi.on("session_tree", (event, ctx) => restore(ctx));
		pi.on("before_agent_start", async (event) => {
			automatic = event.messageType === "custom" && event.message.customType === "goal:continued";
			if (entry?.file) await restoreObjectiveFile(entry.file, options.agentDir);
		});
		pi.on("agent_start", () => {
			if (running) return;
			running = true;
			progress = { tool: false, text: "", thinking: "" };
			updateClock();
		});
		pi.on("message_end", ({ message }) => {
			// A user can steer a running turn without a second before_agent_start.
			if (message.role === "user") automatic = false;
			if (message.role !== "assistant" || message.stopReason === "aborted") return;
			if (progress) {
				for (const part of message.content) {
					if (part.type === "text") progress.text += part.text;
					else if (part.type === "thinking") progress.thinking += part.thinking;
					else if (part.type === "toolCall" && part.name !== "get_goal") progress.tool = true;
				}
			}
			accountResponse(message);
		});
		pi.on("agent_end", ({ messages }) => {
			// A cancelled stream can bypass message_end's policy while still committing its final response.
			const message = messages.at(-1);
			if (message?.role === "assistant" && message.stopReason === "aborted") accountResponse(message);
		});
		pi.on("agent_settled", (event, ctx) => {
			const ran = running;
			account();
			journal();
			running = false;
			updateClock();
			if (event.outcome === "error" && (entry?.goal.status === "active" || entry?.goal.status === "budget_limited")) {
				changeStatus("blocked", true);
				return;
			}
			if (entry?.goal.status !== "active") return;
			if (event.aborted) {
				changeStatus("paused");
				return;
			}
			if (!ran) return;
			if (progress) {
				const words = (progress.text.trim() || progress.thinking.trim()).replace(/\s+/g, " ");
				if (!automatic || progress.tool) recent.length = 0;
				const stalled = !words || recent.includes(words);
				idleRuns = automatic && !progress.tool && stalled ? idleRuns + 1 : 0;
				if (words) recent.push(words);
				if (recent.length > 4) recent.shift();
				progress = undefined;
			}
			automatic = false;
			if (idleRuns >= 3) {
				changeStatus("blocked");
				ctx.ui.notify("Goal stalled. Use /goal resume to continue.");
			} else continueIfIdle(ctx);
		});
		pi.on("session_shutdown", () => {
			cancelContinuation();
			epoch++;
			running = false;
			ui = undefined;
			updateClock();
		});
	};
}
