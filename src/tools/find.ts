import { stat } from "node:fs/promises";
import path from "node:path";
import Type from "typebox";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { checkAbort, literalPath, localExists, numericLimit, resolveToolPath } from "./fs/paths.ts";
import { SKIPPED_NOTICE, searchOutput } from "./fs/search-output.ts";
import { pathGlob, walkFiles } from "./fs/walk.ts";
import { DEFAULT_MAX_BYTES } from "./output/index.ts";
import type { FindToolDetails, FindToolOptions, TypeBoxAgentTool } from "./types.ts";

export type { FindOperations, FindToolDetails, FindToolInput, FindToolOptions } from "./types.ts";

const DEFAULT_LIMIT = 1000;
const findOutputSchema = Type.Object({ paths: Type.Array(Type.String()) });
const findSchema = Type.Object({
	pattern: Type.String({
		description:
			"Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
	}),
	path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export const findToolSystemPromptContribution = {
	snippet: "Find files by glob pattern (respects .gitignore)",
	guidelines: [],
} as const;

export function relativizeFindResultPath(
	resultPath: string,
	searchPath: string,
	pathModule: path.PlatformPath = path,
): string {
	const trailing = resultPath.endsWith(pathModule.sep) || (pathModule.sep === "\\" && resultPath.endsWith("/"));
	const relative = pathModule.isAbsolute(resultPath) ? pathModule.relative(searchPath, resultPath) : resultPath;
	const result = relative.split(pathModule.sep).join("/");
	return trailing && !result.endsWith("/") ? `${result}/` : result;
}

async function* findLocal(root: string, pattern: string, onSkip: () => void, signal?: AbortSignal) {
	const matcher = pathGlob(pattern, pattern.toLowerCase() === pattern);
	for await (const { entry, relativePath } of walkFiles(root, signal, onSkip)) {
		if (matcher(relativePath, literalPath(relativePath, root))) yield relativePath + (entry.isDirectory() ? "/" : "");
	}
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): FileToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const ops = options?.operations;
	const exists = ops?.exists ?? localExists;
	return {
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Local results follow depth-first filesystem enumeration order. Backslashes and line breaks in paths are escaped in text. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).${options?.searchPreview ? " Large default previews show head and tail with a file containing the original result." : ""}`,
		promptSnippet: findToolSystemPromptContribution.snippet,
		parameters: findSchema,
		outputSchema: findOutputSchema,
		async execute(toolCallId, { pattern, path: searchPath, limit }, signal, onUpdate, ctx) {
			const root = await resolveToolPath(searchPath || ".", ctx?.cwd || cwd, exists, signal);
			const found = await exists(root);
			checkAbort(signal);
			if (!found) throw new Error(`Path not found: ${root}`);
			if (!ops && !(await stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
			checkAbort(signal);
			const countLimit = numericLimit(limit, DEFAULT_LIMIT);
			let skipped = false;
			const onSkip = () => {
				skipped = true;
			};
			const rows = ops
				? await ops.glob(pattern, root, {
						ignore: ["**/node_modules/**", "**/.git/**"],
						limit: Math.min(countLimit + 1, Number.MAX_SAFE_INTEGER),
					})
				: findLocal(root, pattern, onSkip, signal);
			checkAbort(signal);
			const output = searchOutput(options?.searchPreview && limit === undefined);
			const paths: string[] = [];
			let countReached = false;
			for await (const row of rows) {
				checkAbort(signal);
				if (paths.length === countLimit) {
					countReached = true;
					break;
				}
				const name = relativizeFindResultPath(row, root);
				output.add(name.replaceAll("\\", "\\\\").replaceAll("\r", "\\r").replaceAll("\n", "\\n"));
				if (output.exceeded) break;
				paths.push(name);
			}
			checkAbort(signal);
			const limitNotice = ops
				? `${countLimit} results limit reached`
				: `${countLimit} results limit reached. Use limit=${countLimit * 2} for more, or refine pattern`;
			const notices = countReached ? [limitNotice] : [];
			if (skipped) notices.push(SKIPPED_NOTICE);
			const result = await output.finish<FindToolDetails>(
				"No files found matching pattern",
				notices,
				countReached ? { resultLimitReached: countLimit } : {},
			);
			return { ...result, structuredContent: { paths } };
		},
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): TypeBoxAgentTool<typeof findSchema> {
	return wrapFileTool(createFindToolDefinition(cwd, options));
}
