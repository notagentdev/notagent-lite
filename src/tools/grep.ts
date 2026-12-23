import { stat } from "node:fs/promises";
import Type from "typebox";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { grepLocal } from "./fs/grep-lines.ts";
import { checkAbort, hasCode, numericLimit, resolveToolPath } from "./fs/paths.ts";
import { grepWithRipgrep } from "./fs/ripgrep.ts";
import { SKIPPED_NOTICE, searchOutput } from "./fs/search-output.ts";
import { DEFAULT_MAX_BYTES, GREP_MAX_LINE_LENGTH, truncateLine } from "./output/index.ts";
import type { GrepToolDetails, GrepToolOptions, TypeBoxAgentTool } from "./types.ts";

export type { GrepOperations, GrepToolDetails, GrepToolInput, GrepToolOptions } from "./types.ts";

const DEFAULT_LIMIT = 100;
const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(
		Type.String({
			description:
				"Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
		}),
	),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Number({ description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export const grepToolSystemPromptContribution = {
	snippet: "Search file contents for patterns (respects .gitignore)",
	guidelines: [],
} as const;

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): FileToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const env = { ...process.env };
	const ripgrep = options?.searchBackend === "none" ? undefined : options?.searchBackend;
	const isDirectory = options?.operations?.isDirectory ?? (async (path: string) => (await stat(path)).isDirectory());
	const exists =
		options?.operations &&
		(async (path: string) => {
			try {
				await isDirectory(path);
				return true;
			} catch (error) {
				if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
				throw error;
			}
		});
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Uses ${ripgrep ? "Rust regular expressions (ripgrep) in ripgrep traversal order" : "JavaScript regular expressions in depth-first filesystem enumeration order"}. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.${options?.searchPreview ? " Large default previews show head and tail with a file containing the original result." : ""}`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		async execute(toolCallId, input, signal, onUpdate, ctx) {
			const base = ctx?.cwd || cwd;
			const root = await resolveToolPath(input.path || ".", base, exists, signal);
			let directory: boolean;
			try {
				directory = await isDirectory(root);
			} catch (error) {
				checkAbort(signal);
				if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTDIR")) throw error;
				throw new Error(`Path not found: ${root}`, { cause: error });
			}
			checkAbort(signal);
			const context = Math.min(numericLimit(input.context, 0, 0), DEFAULT_MAX_BYTES);
			const limit = numericLimit(input.limit, DEFAULT_LIMIT);
			let skipped = false;
			const onSkip = () => {
				skipped = true;
			};
			const matches = ripgrep
				? grepWithRipgrep(ripgrep, root, base, directory, input, context, env, signal, onSkip)
				: grepLocal(root, directory, input, context, signal, onSkip);
			const output = searchOutput(options?.searchPreview && input.limit === undefined);
			const details: GrepToolDetails = {};
			let count = 0;
			let lastFile: string | undefined;
			let trailingEnd = 0;
			for await (const row of matches) {
				checkAbort(signal);
				const withinLimit = count < limit;
				const trailing = row.path === lastFile && row.number <= trailingEnd;
				if (withinLimit || trailing) {
					const { text, wasTruncated } = truncateLine(row.text.replace(/\r$/, ""));
					const separator = withinLimit && row.match ? ":" : "-";
					output.add(`${row.path}${separator}${row.number}${separator} ${text}`);
					if (wasTruncated) details.linesTruncated = true;
				}
				if (withinLimit && row.match) {
					count++;
					lastFile = row.path;
					trailingEnd = row.number + context;
				} else if (row.match) {
					details.matchLimitReached = limit;
				}
				if (output.exceeded || (details.matchLimitReached && (!trailing || row.number === trailingEnd))) break;
			}
			checkAbort(signal);
			const notices = details.matchLimitReached
				? [`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`]
				: [];
			if (skipped) notices.push(SKIPPED_NOTICE);
			const lineNotice = details.linesTruncated
				? `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`
				: undefined;
			return output.finish<GrepToolDetails>("No matches found", notices, details, lineNotice);
		},
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): TypeBoxAgentTool<typeof grepSchema> {
	return wrapFileTool(createGrepToolDefinition(cwd, options));
}
