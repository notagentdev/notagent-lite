import { Text } from "@notagent-lite/tui";
import { Theme } from "../../config/index.ts";
import { GOAL_MESSAGE_LABELS, GOAL_TOOLS, type GoalExtensionOptions } from "../../goal/index.ts";
import { AppKeybindingsManager } from "../keybindings.ts";
import { dotHeading } from "../primitives/dot.ts";
import { BODY_COLUMN, toolHeader } from "../primitives/tool-header.ts";
import { blankRow, textRows } from "../text/layout.ts";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";
import { EditorDialog } from "./editor-dialog.ts";
import { SelectDialog } from "./select-dialog.ts";

const labels: Readonly<Record<string, string>> = {
	"goal:continued": GOAL_MESSAGE_LABELS.continued,
	"goal:budget": GOAL_MESSAGE_LABELS.budget,
	"goal:edited": GOAL_MESSAGE_LABELS.edited,
};

export const goalMessageRenderer: NonNullable<GoalExtensionOptions["messageRenderer"]> = (message, options, theme) => {
	const label = labels[message.customType];
	return label ? new Text(theme.fg("muted", label), 0, 0) : undefined;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function objectivePreview(objective: string): string {
	let end = objective.length;
	let count = 0;
	for (const { index } of graphemes.segment(objective)) {
		if (count++ !== 60) continue;
		end = index;
		break;
	}
	return sanitizeLine(objective.slice(0, end));
}

export const goalToolRenderer: NonNullable<GoalExtensionOptions["toolRenderer"]> = (name, next) => {
	const custom = next();
	const [get, create, update] = GOAL_TOOLS;
	if (custom || (name !== get && name !== create && name !== update)) return custom;
	return {
		renderShell: "self",
		renderCall: (args, theme, context) => {
			if (!(theme instanceof Theme)) throw new Error("The terminal did not supply goal dialog styling");
			let action = "get";
			if (name === create) {
				const objective = typeof args === "object" && args !== null && "objective" in args ? args.objective : "";
				action = `create: ${typeof objective === "string" ? objectivePreview(objective) : ""}`;
			} else if (name === update) {
				const status = typeof args === "object" && args !== null && "status" in args ? args.status : "";
				action = `update: ${typeof status === "string" ? sanitizeLine(status) : ""}`;
			}
			return {
				invalidate() {},
				render(width) {
					const status = context.isError
						? "error"
						: context.state.goalResult
							? "success"
							: context.executionStarted
								? "running"
								: "queued";
					return [
						blankRow(width),
						...toolHeader(
							theme,
							{
								heading: dotHeading(theme, "Goal", status, true),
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
			context.state.goalResult = !options.isPartial;
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			const details: unknown = result.details;
			let summary: string | undefined;
			if (
				!context.isError &&
				!options.expanded &&
				typeof details === "object" &&
				details !== null &&
				"goal" in details
			) {
				const goal = details.goal;
				if (goal === null) summary = "No goal is currently set.";
				else if (typeof goal === "object" && goal !== null && "status" in goal && typeof goal.status === "string")
					summary = sanitizeLine(`Goal ${goal.status}`);
			}
			const body = summary === undefined ? theme.fg("toolOutput", sanitizeText(text)) : theme.fg("muted", summary);
			const hint =
				options.expanded && text.trim()
					? `\n${theme.fg("muted", `(${context.keyText("app.tools.expand")} to collapse)`)}`
					: "";
			return new Text(body + hint, BODY_COLUMN, 0);
		},
	};
};

export const showGoalEditor: NonNullable<GoalExtensionOptions["editor"]> = (context, prefill) => {
	const title = "Edit goal";
	return context.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			if (!(theme instanceof Theme) || !(keybindings instanceof AppKeybindingsManager))
				throw new Error("The terminal did not supply goal dialog styling");
			return new EditorDialog(
				tui,
				{ theme, keybindings },
				{
					title,
					description: "Type a goal objective and press Enter",
					prefill,
					onDone: done,
				},
			);
		},
		{ blocked: { kind: "question", message: title } },
	);
};

export const showGoalSelect: NonNullable<GoalExtensionOptions["select"]> = (context, dialog) =>
	context.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			if (!(theme instanceof Theme) || !(keybindings instanceof AppKeybindingsManager))
				throw new Error("The terminal did not supply goal dialog styling");
			return new SelectDialog(
				{ theme, keybindings },
				{
					title: dialog.title,
					description: dialog.subtitle,
					options: dialog.choices.map(({ label }) => label),
					optionDescriptions: new Map(dialog.choices.map(({ label, description }) => [label, description])),
					onDone: done,
				},
			);
		},
		{ blocked: { kind: "question", message: dialog.title } },
	);
