import { Text } from "@notagent-lite/tui";
import { Theme } from "../../config/index.ts";
import type { MessageRenderer, ToolRenderers } from "../../extensions/index.ts";
import { TASK_NOTIFICATION_TYPE, TASK_TOOL_NAMES } from "../../tools/index.ts";
import { dotHeading } from "../primitives/dot.ts";
import { BODY_COLUMN, toolHeader } from "../primitives/tool-header.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";

const [list, output, stop] = TASK_TOOL_NAMES;

export const taskMessageRenderer: MessageRenderer = (...[message, , theme]) => {
	if (message.customType !== TASK_NOTIFICATION_TYPE) return;
	const details = message.details;
	if (typeof details !== "object" || details === null || !("summary" in details)) return;
	if (typeof details.summary !== "string") return;
	return new Text(theme.fg("muted", sanitizeLine(details.summary)), 0, 0);
};

export function taskToolRenderer(name: string): ToolRenderers | undefined {
	if (name !== list && name !== output && name !== stop) return;
	return {
		renderShell: "self",
		renderCall: (args, theme, context) => {
			if (!(theme instanceof Theme)) throw new Error("The terminal did not supply task styling");
			const values = typeof args === "object" && args !== null ? args : {};
			const id = "task_id" in values && typeof values.task_id === "string" ? sanitizeLine(values.task_id) : "";
			const action =
				name === list
					? "all" in values && values.all
						? "list all"
						: "list running"
					: `${name === output ? "output" : "stop"} ${id}`;
			return {
				invalidate() {},
				render(width) {
					const status = context.isError
						? "error"
						: context.state.taskResult
							? "success"
							: context.executionStarted
								? "running"
								: "queued";
					return [
						blankRow(width),
						...toolHeader(
							theme,
							{
								heading: dotHeading(theme, "Task", status, true),
								renderContent: (available) => textRows(theme.fg("muted", action), 0, available),
								parens: true,
							},
							width,
							{ rowMeasurements: 0 },
						),
					];
				},
			};
		},
		renderResult: (result, options, theme, context) => {
			context.state.taskResult = !options.isPartial;
			const details: unknown = result.details;
			if (!options.expanded && !context.isError && typeof details === "object" && details !== null) {
				if ("count" in details && typeof details.count === "number") {
					const count = details.count;
					return new Text(theme.fg("muted", `${count} ${count === 1 ? "task" : "tasks"}`), BODY_COLUMN, 0);
				}
				if ("status" in details && typeof details.status === "string") {
					const status = details.status === "killed" ? "stopped" : details.status.replaceAll("_", " ");
					return new Text(theme.fg("muted", sanitizeLine(status)), BODY_COLUMN, 0);
				}
			}
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			return new Text(theme.fg("toolOutput", sanitizeText(text)), BODY_COLUMN, 0);
		},
	};
}
