import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import Type from "typebox";
import { writeFileAtomic } from "../fs/index.ts";
import { CACHEABLE_TEXT_LENGTH } from "../prompt-cache/index.ts";
import { type FileToolDefinition, wrapFileTool } from "./fs/definition.ts";
import { editDiff } from "./fs/diff.ts";
import { matchEdits } from "./fs/edit-match.ts";
import { defaultMutationCoordinator, mutationTarget } from "./fs/mutation.ts";
import { checkAbort, hasCode, resolveToolPath } from "./fs/paths.ts";
import type { EditToolDetails, EditToolInput, EditToolOptions, TypeBoxAgentTool } from "./types.ts";

export type { EditOperations, EditToolDetails, EditToolInput, EditToolOptions } from "./types.ts";

const replacement = Type.Object({
	oldText: Type.String({
		description:
			"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
	}),
	newText: Type.String({ description: "Replacement text for this targeted edit." }),
});

const editSchema = Type.Object({
	path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
	edits: Type.Array(replacement, {
		description:
			"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
	}),
});

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: [
		"Use edit for targeted changes. Batch changes to one file in a single call.",
		"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
	],
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isReplacement(value: unknown) {
	return isRecord(value) && typeof value.oldText === "string" && typeof value.newText === "string";
}

function prepareArguments(input: unknown): EditToolInput {
	if (!isRecord(input)) return input as EditToolInput;
	const { oldText, newText, ...args } = input;
	let edits = args.edits;
	if (typeof edits === "string") {
		try {
			const parsed: unknown = JSON.parse(edits);
			if (Array.isArray(parsed) || isReplacement(parsed)) edits = parsed;
		} catch (error) {
			// Keep malformed strings for the standard schema validation error.
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	if (isReplacement(edits)) edits = [edits];
	if (typeof oldText === "string" && typeof newText === "string") {
		edits = [...(Array.isArray(edits) ? edits : []), { oldText, newText }];
	}
	return { ...args, edits } as EditToolInput;
}

async function checkEditAccess(path: string, canAccess: () => Promise<void>, signal?: AbortSignal): Promise<void> {
	try {
		await canAccess();
	} catch (error) {
		checkAbort(signal);
		const message = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
		throw new Error(`Could not edit file: ${path}. ${message}.`, { cause: error });
	}
	checkAbort(signal);
}

function calculateEdit(path: string, buffer: Uint8Array, edits: EditToolInput["edits"]) {
	let raw: string;
	try {
		raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
	} catch (error) {
		throw new Error(`Could not edit file: ${path}. File is not valid UTF-8.`, { cause: error });
	}
	const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
	const { base, updated, content } = matchEdits(raw.slice(bom.length), edits, path);
	return { content: bom + content, details: editDiff(path, base, updated) };
}

export async function previewEdit(cwd: string, input: unknown, signal?: AbortSignal): Promise<EditToolDetails> {
	const { path, edits } = prepareArguments(isRecord(input) ? input : {});
	if (typeof path !== "string" || !Array.isArray(edits) || !edits.length || !edits.every(isReplacement))
		throw new Error("Edit tool input is invalid. Provide a path and at least one replacement.");
	const absolute = await resolveToolPath(path, cwd, undefined, signal);
	await checkEditAccess(path, () => access(absolute, constants.R_OK), signal);
	if (!(await stat(absolute)).isFile()) throw new Error(`Cannot edit a non-regular file: ${path}`);
	const buffer = await readFile(absolute, { signal });
	checkAbort(signal);
	return calculateEdit(path, buffer, edits).details;
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): FileToolDefinition<typeof editSchema, EditToolDetails | undefined> {
	const ops = options?.operations;
	const mutations = options?.mutations ?? defaultMutationCoordinator;
	const canEdit = ops?.access ?? ((path: string) => access(path, constants.R_OK | constants.W_OK));
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments,
		async execute(toolCallId, { path, edits }, signal, onUpdate, ctx) {
			checkAbort(signal);
			if (!Array.isArray(edits) || edits.length === 0) {
				throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
			}
			const exists =
				ops &&
				(async (absolute: string) => {
					try {
						await ops.access(absolute);
						return true;
					} catch (error) {
						if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
						throw error;
					}
				});
			const absolute = await resolveToolPath(path, ctx?.cwd || cwd, exists, signal);
			const edit = async () => {
				checkAbort(signal);
				await checkEditAccess(path, () => canEdit(absolute), signal);
				const destination = ops ? absolute : await mutationTarget(absolute);
				checkAbort(signal);
				if (!ops && !(await stat(destination)).isFile()) throw new Error(`Cannot edit a non-regular file: ${path}`);
				checkAbort(signal);
				const buffer = ops ? await ops.readFile(destination) : await readFile(destination, { signal });
				checkAbort(signal);
				const { content, details } = calculateEdit(path, buffer, edits);
				checkAbort(signal);
				if (ops) await ops.writeFile(destination, content);
				else {
					await writeFileAtomic(destination, content, {
						preserveMode: true,
						signal,
						// Another editor can save outside our mutation queue, including during a rename retry.
						async beforeRename() {
							const current = await readFile(destination, { signal });
							if (!current.equals(buffer))
								throw new Error(`File changed during edit: ${path}. Read it again before retrying.`);
						},
					});
				}
				const lean =
					options?.leanResult &&
					edits.some(({ oldText, newText }) => Math.max(oldText.length, newText.length) >= CACHEABLE_TEXT_LENGTH);
				const text = lean
					? `Edited ${edits.length} block${edits.length === 1 ? "" : "s"} in ${path}`
					: `Successfully replaced ${edits.length} block(s) in ${path}.`;
				return { content: [{ type: "text" as const, text }], details };
			};
			return ops ? mutations.remote(ops, absolute, edit, signal) : mutations.local(absolute, edit, signal);
		},
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): TypeBoxAgentTool<typeof editSchema> {
	return wrapFileTool(createEditToolDefinition(cwd, options));
}
