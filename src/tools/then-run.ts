import { Type } from "typebox";
import type { ToolDef, ToolName } from "./types.ts";

const GUIDELINE =
	"When a check follows a change, put its command in then_run of the last edit or write call. Use a separate shell call only if you must see the change first.";

const parameter = Type.Optional(
	Type.String({
		description:
			"Shell command to run once this change succeeded, such as the test that covers it. Its output comes back with this result, which saves a request. Calls of one reply run in order, so set it on the last change the command needs.",
	}),
);

/** Details of the shell result behind `then_run`; its content follows the first block of the tool result. */
export interface ThenRunDetails {
	thenRun?: { details: unknown; isError: boolean };
}

/**
 * Adds `then_run` to a tool that changes a file (the thenRun experiment). The command is a nested call of the
 * session's shell tool, so hooks, approvals and deadlines treat it like any other shell command. It does not
 * run when the change fails. A failing command leaves the change in place, and the result stays a success
 * that names the failure.
 */
export function withThenRun(definition: ToolDef, shell: ToolName): ToolDef {
	return {
		...definition,
		promptGuidelines: [...(definition.promptGuidelines ?? []), GUIDELINE],
		parameters: Type.Object({ ...definition.parameters.properties, then_run: parameter }),
		// The command must see every change the same reply made before it.
		executionMode: "sequential",
		async execute(id, { then_run: command, ...change }, signal, onUpdate, context) {
			const result = await definition.execute(id, change, signal, onUpdate, context);
			if (typeof command !== "string" || command.trim() === "") return result;
			const { result: run, isError } = await context.executeTool(shell, { command }, { signal });
			const note = isError ? "The change is in place, but then_run failed:" : "then_run:";
			const [first, ...rest] = result.content;
			const text = first?.type === "text" ? `${first.text}\n\n${note}` : note;
			const details: ThenRunDetails = { ...result.details, thenRun: { details: run.details, isError } };
			return { ...result, content: [{ type: "text", text }, ...rest, ...run.content], details };
		},
	};
}
