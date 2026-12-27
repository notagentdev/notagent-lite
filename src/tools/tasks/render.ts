import { truncateTail } from "../output/index.ts";
import type { DetachedShell, ShellTask, ShellTaskOutput, ShellTaskSnapshot } from "./manager.ts";

export const TASK_NOTIFICATION_TYPE = "notagent-lite.task-finished";

const STOPPED_DESCENDANTS =
	"note: Processes that the command left running were stopped when it ended. To keep a process running, make it the command itself, without & or nohup.";

export function renderDetachedResult({ task, reason, output }: DetachedShell) {
	const opening = {
		deadline: "The command reached its foreground deadline and was moved to the background.",
		detached: "The command was moved to the background.",
		started: "Started in the background.",
	}[reason];
	const preview = reason === "started" ? "" : output.preview;
	const text = [
		`task_id: ${task.id}`,
		"status: running",
		`description: ${task.description}`,
		opening,
		"next_step: its result arrives on its own in a later turn — do not wait for it or poll task_output; carry on with other work.",
		"next_step: use task_stop only if it must be cancelled.",
		...(preview ? ["", "output so far:", preview] : []),
	].join("\n");
	return {
		content: [{ type: "text" as const, text }],
		details: { taskId: task.id, fullOutputPath: output.path },
		structuredContent: {
			task_id: task.id,
			status: "running",
			description: task.description,
			output: preview,
			...(output.path ? { full_output_path: output.path } : {}),
		},
	};
}

export function renderTask(task: ShellTask): string {
	const elapsed = Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000);
	return [
		`task_id: ${task.id}`,
		"kind: shell",
		`status: ${task.status}`,
		`description: ${task.description}`,
		`command: ${task.command}`,
		...(task.pid ? [`pid: ${task.pid}`] : []),
		...(task.exitCode === undefined ? [] : [`exit_code: ${task.exitCode}`]),
		...(task.stopReason ? [`stop_reason: ${task.stopReason}`] : []),
		...(task.cleanupError ? [`cleanup_error: ${task.cleanupError}`] : []),
		...(task.descendantsStopped ? [STOPPED_DESCENDANTS] : []),
		`${task.status === "running" ? "running_for" : "ran_for"}: ${elapsed}s`,
	].join("\n");
}

export function renderTaskOutput(output: ShellTaskOutput): string[] {
	return [
		`output_bytes: ${output.totalBytes}`,
		...(output.path ? [`output_path: ${output.path}`] : []),
		...(output.error ? [`output_error: ${output.error}`] : []),
		...(output.truncated ? ["[Showing a capped output tail.]"] : []),
		"[output]",
		output.preview || "(nothing yet)",
	];
}

function summary(task: ShellTask): string {
	switch (task.status) {
		case "timed_out":
			return `${task.description} reached its deadline and was stopped.`;
		case "killed":
			return task.stopReason
				? `${task.description} was stopped: ${task.stopReason}`
				: `${task.description} was stopped.`;
		case "failed":
			if (task.stopReason) return `${task.description} failed: ${task.stopReason}`;
			if (task.exitCode !== undefined) return `${task.description} failed with exit code ${task.exitCode}.`;
			break;
	}
	return `${task.description} ${task.status}.`;
}

function escapeAttribute(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function taskNotification({ task, output }: ShellTaskSnapshot) {
	const sentence = summary(task);
	const tail = truncateTail(output.preview, { maxBytes: 3_000 });
	return {
		customType: TASK_NOTIFICATION_TYPE,
		display: true,
		details: { taskId: task.id, status: task.status, kind: "shell", summary: sentence },
		content: [
			`<task-finished task_id="${task.id}" kind="shell" status="${task.status}">`,
			sentence,
			...(task.exitCode === undefined ? [] : [`exit_code: ${task.exitCode}`]),
			...(task.cleanupError ? [`cleanup_error: ${task.cleanupError}`] : []),
			...(task.descendantsStopped ? [STOPPED_DESCENDANTS] : []),
			...(output.path
				? [
						`<output-file path="${escapeAttribute(output.path)}" bytes="${output.totalBytes}">`,
						"Read this file for the complete output.",
						"</output-file>",
					]
				: []),
			...(output.error ? [`output_error: ${output.error}`] : []),
			...(tail.content
				? [
						`<output-excerpt bytes="${output.totalBytes}" truncated="${output.truncated || tail.truncated}">`,
						tail.content,
						"</output-excerpt>",
					]
				: []),
			"</task-finished>",
		].join("\n"),
	};
}
