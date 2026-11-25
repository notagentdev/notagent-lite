import { randomUUID } from "node:crypto";
import type { ExtensionRunner, SessionBoundaryDraft } from "../extensions/index.ts";
import { foldReplacements } from "../fold/index.ts";
import { buildSessionProjection, type SessionEntry } from "../session/index.ts";
import { withoutContextFolding } from "./fold-index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { convertToLlm, isContextMessage, projectRequestSystem } from "./request.ts";

function previewEntries(generation: Generation, drafts: SessionBoundaryDraft[]): SessionEntry[] {
	const branch = generation.session.getBranch();
	let parentId = generation.session.getLeafId();
	for (const draft of drafts) {
		const id = randomUUID();
		const metadata = { id, parentId, timestamp: new Date().toISOString() };
		switch (draft.type) {
			case "custom":
			case "custom_message":
				if (typeof draft.customType !== "string") throw new Error("Invalid boundary custom type");
				if (draft.type === "custom_message" && typeof draft.content !== "string" && !Array.isArray(draft.content))
					throw new Error("Invalid boundary custom content");
				branch.push({ ...draft, ...metadata });
				break;
			case "context_edit":
				branch.push({ ...draft, ...metadata });
				break;
			case "compaction":
				if (typeof draft.summary !== "string") throw new Error("Invalid boundary summary");
				branch.push({
					...draft,
					...metadata,
					firstKeptEntryId: draft.firstKeptEntryId ?? id,
					tokensBefore: 0,
					fromHook: true,
				});
				break;
			default:
				throw new Error("Unknown boundary draft type");
		}
		parentId = id;
	}
	return branch;
}

export function dispatchBoundary(
	generation: Generation,
	event: Parameters<ExtensionRunner["emitBoundary"]>[0],
): ReturnType<ExtensionRunner["emitBoundary"]> {
	return generation.extensions.emitBoundary(event, (entries) => {
		const branch = entries.length ? previewEntries(generation, entries) : undefined;
		const projection = branch
			? buildSessionProjection(branch, undefined, undefined, generation.folding ? foldReplacements(branch) : [])
			: generation.project();
		const contextMessages = (
			branch && !generation.folding ? withoutContextFolding(projection.messages) : projection.messages
		).filter(isContextMessage);
		return {
			contextEntries: projection.entries.slice(),
			contextMessages,
			llmMessages: convertToLlm(
				projectRequestSystem(
					contextMessages,
					generation.catalog.hiddenNames,
					generation.runSystemOptions?.forceSystemPrompt,
				),
			),
			pendingMessages: generation.queue.snapshot().map(({ message }) => message),
			canContinue: event.outcome === "completed",
		};
	});
}

export async function applyBoundary(
	generation: Generation,
	event: Parameters<ExtensionRunner["emitBoundary"]>[0],
	signal: AbortSignal,
): Promise<boolean> {
	if (signal.aborted || !generation.extensions.hasHandlers(event.type)) return false;
	const canContinue = event.outcome === "completed";
	const result = await awaitPolicy(() => dispatchBoundary(generation, event), signal).catch((error: unknown) => {
		if (!signal.aborted) throw error;
	});
	if (!result?.valid || signal.aborted) return false;
	return generation.writes.run(async () => {
		if (signal.aborted) return false;
		const entries = structuredClone(result.entries);
		if (entries.length) {
			const branch = previewEntries(generation, entries);
			buildSessionProjection(branch, undefined, undefined, generation.folding ? foldReplacements(branch) : []);
		}
		for (const entry of entries) {
			if (signal.aborted) return false;
			if (entry.type === "custom_message") {
				const { customType, content, display, details } = entry;
				await generation.commitWithinWriter(
					{ role: "custom", timestamp: Date.now(), customType, content, display, details },
					{ signal, announce: true },
				);
				continue;
			}
			const session = generation.session;
			const id =
				entry.type === "custom"
					? await session.appendCustomEntry(entry.customType, entry.data)
					: entry.type === "context_edit"
						? await session.appendContextEdit(entry.targetId, entry.replacement)
						: await session.appendCompaction(
								entry.summary,
								entry.firstKeptEntryId,
								0,
								entry.details,
								true,
								entry.usage,
							);
			generation.announceEntry(id);
		}
		return canContinue && result.continue;
	});
}
