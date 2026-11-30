import type { Dirent } from "node:fs";
import { stat } from "node:fs/promises";
import Type from "typebox";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { checkAbort, hasCode, literalPath, localExists, numericLimit, resolveToolPath } from "./fs/paths.ts";
import { searchOutput } from "./fs/search-output.ts";
import { sortedPrefix } from "./fs/sorted-prefix.ts";
import { directoryEntries } from "./fs/walk.ts";
import { DEFAULT_MAX_BYTES } from "./output/index.ts";
import type { LsToolDetails, LsToolOptions, TypeBoxAgentTool } from "./types.ts";

export type { LsOperations, LsToolDetails, LsToolInput, LsToolOptions } from "./types.ts";

const DEFAULT_LIMIT = 500;
const lsSchema = Type.Object({
	path: Type.Optional(Type.String({ description: "Directory to list (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
});

export const lsToolSystemPromptContribution = {
	snippet: "List directory contents",
	guidelines: [],
} as const;

function compareName(a: string, b: string): number {
	return a.toLowerCase().localeCompare(b.toLowerCase());
}

async function localListing(root: string, limit: number, signal?: AbortSignal) {
	const prefix = sortedPrefix<{ entry: Dirent; order: number }>(
		Math.min(limit + 1, Math.floor(DEFAULT_MAX_BYTES / 2) + 2),
		(a, b) => compareName(a.entry.name, b.entry.name) || a.order - b.order,
	);
	let count = 0;
	for await (const entry of directoryEntries(root, signal)) prefix.add({ entry, order: count++ });
	return { entries: prefix.entries().map(({ entry }) => entry), count };
}

export function createLsToolDefinition(
	cwd: string,
	options?: LsToolOptions,
): FileToolDefinition<typeof lsSchema, LsToolDetails | undefined> {
	const ops = options?.operations;
	const exists = ops?.exists ?? localExists;
	const metadata = ops?.stat ?? stat;
	return {
		name: "ls",
		label: "ls",
		description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).${options?.searchPreview ? " Large default previews show head and tail with a file containing the original result." : ""}`,
		promptSnippet: lsToolSystemPromptContribution.snippet,
		parameters: lsSchema,
		async execute(toolCallId, { path, limit }, signal, onUpdate, ctx) {
			const root = await resolveToolPath(path || ".", ctx?.cwd || cwd, exists, signal);
			const found = await exists(root);
			checkAbort(signal);
			if (!found) throw new Error(`Path not found: ${root}`);
			if (!(await metadata(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
			checkAbort(signal);
			const countLimit = numericLimit(limit, DEFAULT_LIMIT);
			const listing = ops ? undefined : await localListing(root, countLimit, signal);
			const remote = ops ? (await ops.readdir(root)).slice().sort(compareName) : [];
			const entries = listing?.entries ?? remote;
			const output = searchOutput(options?.searchPreview && limit === undefined);
			let count = 0;
			for (const entry of entries) {
				checkAbort(signal);
				if (count === countLimit) break;
				const name = typeof entry === "string" ? entry : entry.name;
				let directory = typeof entry !== "string" && entry.isDirectory();
				if (!output.exceeded && (typeof entry === "string" || entry.isSymbolicLink())) {
					try {
						directory = (await metadata(literalPath(name, root))).isDirectory();
					} catch (error) {
						checkAbort(signal);
						if (typeof entry === "string") continue;
						if (!hasCode(error, "ENOENT") && !hasCode(error, "ELOOP")) throw error;
					}
				}
				output.add(directory ? `${name}/` : name);
				count++;
			}
			checkAbort(signal);
			const reached = (listing?.count ?? remote.length) > countLimit;
			return output.finish<LsToolDetails>(
				"(empty directory)",
				reached ? [`${countLimit} entries limit reached. Use limit=${countLimit * 2} for more`] : [],
				reached ? { entryLimitReached: countLimit } : {},
			);
		},
	};
}

export function createLsTool(cwd: string, options?: LsToolOptions): TypeBoxAgentTool<typeof lsSchema> {
	return wrapFileTool(createLsToolDefinition(cwd, options));
}
