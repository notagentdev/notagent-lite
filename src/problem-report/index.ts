/**
 * The `report_problem` tool for unattended runs (print, JSON and RPC modes): the model reports a
 * problem with its task or environment that the operator should fix, such as a missing file, a
 * credential that does not work, or a tool that fails without an error. Nobody watches these runs,
 * so such problems otherwise show only as a worse result. A report does not stop the run.
 *
 * Each report is appended to the session journal as a `problem-report` custom entry and written to
 * the run's warning channel (stderr).
 */

import { Type } from "typebox";
import type { ExtensionFactory } from "../extensions/index.ts";

export const PROBLEM_REPORT_TOOL = "report_problem";
export const PROBLEM_REPORT_ENTRY = "problem-report";

export interface ProblemReport {
	summary: string;
	details?: string;
}

const DESCRIPTION = `Report a problem with your task or environment that the operator of this unattended run should fix: a missing file, a credential that does not work, a tool that fails without an error, or instructions that contradict each other. Nobody reads this session while it runs, so a report is the only way the operator learns about the problem. The report does not stop the run; continue the task as far as you can. Do not report failures you can fix yourself.`;

const parameters = Type.Object({
	summary: Type.String({ description: "The problem in one line." }),
	details: Type.Optional(Type.String({ description: "What you tried and what you saw." })),
});

export interface ProblemReportExtensionOptions {
	/** Writes the report for the operator, such as the CLI's warning channel. */
	report: (message: string) => void;
}

export function createProblemReportExtension(options: ProblemReportExtensionOptions): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: PROBLEM_REPORT_TOOL,
			label: "Problem report",
			description: DESCRIPTION,
			exposure: "model-only",
			executionMode: "sequential",
			parameters,
			execute: async (...[, { summary, details }]) => {
				const line = summary.trim();
				if (!line) throw new Error("summary must not be empty");
				const entry: ProblemReport = { summary: line, ...(details?.trim() ? { details: details.trim() } : {}) };
				pi.appendEntry(PROBLEM_REPORT_ENTRY, entry);
				options.report(`Problem report: ${line}${entry.details ? `\n${entry.details}` : ""}`);
				return {
					content: [{ type: "text", text: "Reported to the operator. Continue the task as far as you can." }],
					details: entry,
				};
			},
		});
	};
}
