import { type TSchema, Type } from "typebox";
import type { ToolDefinition } from "../../extensions/index.ts";
import type { ToolDef } from "../types.ts";
import type { ShellTaskManager } from "./manager.ts";
import { renderTask, renderTaskOutput } from "./render.ts";

export const TASK_TOOL_NAMES = ["task_list", "task_output", "task_stop"] as const;
const [list, output, stop] = TASK_TOOL_NAMES;

const listParameters = Type.Object({
	all: Type.Optional(Type.Boolean({ description: "Include finished tasks. Defaults to false." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of tasks to return. Defaults to 20." })),
});
const outputParameters = Type.Object({ task_id: Type.String({ description: "The background task to inspect." }) });
const stopParameters = Type.Object({
	task_id: Type.String({ description: "The background task to stop." }),
	reason: Type.Optional(Type.String({ description: "Short reason, recorded with the task." })),
});
type TaskTool<Parameters extends TSchema> = ToolDefinition<Parameters, object>;

function result(text: string, details: object) {
	return { content: [{ type: "text" as const, text }], details };
}

function unknownTask(id: string): never {
	throw new Error(`No background task with id "${id}".`);
}

export function createTaskToolDefinitions(tasks: ShellTaskManager): ToolDef[] {
	return [
		{
			name: list,
			label: list,
			description: [
				"Lists background tasks and where each one stands.",
				"Use it when you are unsure what is still running or have lost a task ID, for instance after a compaction. It reports each task's ID, kind, status, description, command and exit code.",
				"By default only running tasks are listed. Pass `all` to include ones that have finished.",
				"This changes nothing and is always safe to call.",
			].join("\n\n"),
			parameters: listParameters,
			async execute(...[, { all = false, limit = 20 }]) {
				const found = tasks.list(all);
				const listed = found.slice(0, limit);
				const hidden = found.length - listed.length;
				const header = all ? "Background tasks" : "Running background tasks";
				const text = listed.length ? listed.map(renderTask).join("\n---\n") : "(none)";
				const note = hidden ? `\n\n[${hidden} more. Raise \`limit\` to see them.]` : "";
				return result(`${header} (${listed.length}):\n${text}${note}`, { count: listed.length, all });
			},
		} satisfies TaskTool<typeof listParameters>,
		{
			name: output,
			label: output,
			description: [
				"Returns a task's current status and a tail of its output.",
				"This never waits. It answers with whatever exists at the moment you ask, so it is a progress check you act on and continue from. If you need a result before you can go on, run that work in the foreground instead.",
				"A completion arrives on its own. Use this tool when you want to see progress before then.",
				"The tail is capped. When the full log exists its path is reported, and `read` will page through the whole thing.",
			].join("\n\n"),
			parameters: outputParameters,
			async execute(...[, { task_id }]) {
				const found = tasks.get(task_id);
				if (!found) unknownTask(task_id);
				const { task, output } = found;
				return result(
					[
						`retrieval: ${task.status === "running" ? "in_progress" : "final"}`,
						renderTask(task),
						...renderTaskOutput(output),
					].join("\n"),
					{ taskId: task.id, status: task.status, truncated: output.truncated, outputPath: output.path },
				);
			},
		} satisfies TaskTool<typeof outputParameters>,
		{
			name: stop,
			label: stop,
			description: [
				"Stops a running background task.",
				"Only for work that genuinely has to be cancelled. A task that is finishing normally will report itself. Stopping it to find out where it got to loses whatever it had not written yet.",
				"Stopping is destructive. A command interrupted halfway may leave partial changes behind. A task that has already finished is reported as it stands and nothing happens.",
			].join("\n\n"),
			parameters: stopParameters,
			async execute(...[, { task_id, reason }]) {
				const stopped = await tasks.stop(task_id, reason?.trim() || "Stopped by task_stop");
				if (!stopped) unknownTask(task_id);
				const { task, output } = stopped.result;
				const text = stopped.alreadyFinished ? ["note: already finished; nothing was stopped."] : [];
				return result([renderTask(task), ...text, ...renderTaskOutput(output)].join("\n"), {
					taskId: task.id,
					status: task.status,
					outputPath: output.path,
					alreadyFinished: stopped.alreadyFinished,
				});
			},
		} satisfies TaskTool<typeof stopParameters>,
	];
}
