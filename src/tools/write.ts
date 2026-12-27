import { access, constants, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import Type from "typebox";
import { writeFileAtomic } from "../fs/index.ts";
import { CACHEABLE_TEXT_LENGTH } from "../prompt-cache/index.ts";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { defaultMutationCoordinator, mutationTarget } from "./fs/mutation.ts";
import { checkAbort, hasCode, literalPath, resolveToolPath } from "./fs/paths.ts";
import type { TypeBoxAgentTool, WriteToolOptions } from "./types.ts";

export type { WriteOperations, WriteToolInput, WriteToolOptions } from "./types.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export const writeToolSystemPromptContribution = {
	snippet: "Create or overwrite files",
	guidelines: ["Use write only for new files or complete rewrites."],
} as const;

/** The file is replaced through its directory, which would also work for a read-only file. */
async function checkWriteAccess(path: string, destination: string): Promise<void> {
	try {
		await access(destination, constants.W_OK);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return;
		const message = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
		throw new Error(`Could not write file: ${path}. ${message}.`, { cause: error });
	}
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): FileToolDefinition<typeof writeSchema, undefined> {
	const ops = options?.operations;
	const mutations = options?.mutations ?? defaultMutationCoordinator;
	return {
		name: "write",
		label: "write",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		promptSnippet: writeToolSystemPromptContribution.snippet,
		promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
		parameters: writeSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(toolCallId, { path, content }, signal, onUpdate, ctx) {
			checkAbort(signal);
			const base = ctx?.cwd || cwd;
			if (ops) {
				const absolute = literalPath(path, base);
				await mutations.remote(
					ops,
					absolute,
					async () => {
						checkAbort(signal);
						await ops.mkdir(dirname(absolute));
						checkAbort(signal);
						await ops.writeFile(absolute, content);
					},
					signal,
				);
			} else {
				const absolute = await resolveToolPath(path, base, undefined, signal, true);
				await mutations.local(
					absolute,
					async () => {
						checkAbort(signal);
						const destination = await mutationTarget(absolute);
						await checkWriteAccess(path, destination);
						checkAbort(signal);
						await mkdir(dirname(destination), { recursive: true });
						await writeFileAtomic(destination, content, { preserveMode: true, signal });
					},
					signal,
				);
			}
			const text =
				options?.leanResult && content.length >= CACHEABLE_TEXT_LENGTH
					? `Wrote ${path}`
					: `Successfully wrote to ${path}`;
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): TypeBoxAgentTool<typeof writeSchema> {
	return wrapFileTool(createWriteToolDefinition(cwd, options));
}
