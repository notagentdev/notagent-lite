import { randomUUID } from "node:crypto";
import type { ExtensionRunner, SessionBoundaryDraft } from "../extensions/index.ts";
import { foldReplacements } from "../fold/index.ts";
import { buildSessionProjection, type SessionEntry } from "../session/index.ts";
import type { Generation } from "./generation.ts";
import { convertToLlm, requestTranscript } from "./request.ts";

function previewEntries(generation: Generation, drafts: SessionBoundaryDraft[]): SessionEntry[] {
	const branch = generation.session.getBranch();
	let parentId = generation.session.getLeafId();
	for (const draft of drafts) {
		const id = randomUUID();
		const metadata = { id, parentId, timestamp: new Date().toISOString() };
		branch.push(
			draft.type === "compaction"
				? { ...draft, ...metadata, firstKeptEntryId: draft.firstKeptEntryId ?? id, tokensBefore: 0, fromHook: true }
				: { ...draft, ...metadata },
		);
		parentId = id;
	}
	return branch;
}

export async function applyBoundary(
	generation: Generation,
	event: Parameters<ExtensionRunner["emitBoundary"]>[0],
	signal: AbortSignal,
): Promise<boolean> {
	if (signal.aborted || !generation.extensions.hasHandlers(event.type)) return false;
	const canContinue = event.outcome === "completed";
	const result = await generation.extensions.emitBoundary(event, (entries) => {
		const branch = entries.length ? previewEntries(generation, entries) : undefined;
		const projection = branch
			? buildSessionProjection(branch, undefined, undefined, generation.folding ? foldReplacements(branch) : [])
			: generation.project();
		const contextMessages = requestTranscript(
			generation.runSystem ?? generation.system,
			projection.messages,
			generation.runSystem !== undefined,
		);
		return {
			contextEntries: projection.entries.slice(),
			contextMessages,
			llmMessages: convertToLlm(contextMessages),
			pendingMessages: generation.queue.snapshot().map(({ message }) => message),
			canContinue,
		};
	});
	if (!result.valid || signal.aborted) return false;
	for (const entry of result.entries) {
		if (signal.aborted) return false;
		if (entry.type === "custom_message") {
			const { customType, content, display, details } = entry;
			await generation.commit(
				{ role: "custom", timestamp: Date.now(), customType, content, display, details },
				{ signal, announce: true },
			);
			continue;
		}
		await generation.writes.run(async () => {
			signal.throwIfAborted();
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
		});
	}
	return canContinue && result.continue;
}
