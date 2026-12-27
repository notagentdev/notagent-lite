import { access } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { collectEntriesForBranchSummary, generateBranchSummary } from "../compaction/index.ts";
import type { ExtensionCommandContextActions, ReplacedSessionContext } from "../extensions/index.ts";
import { type SessionEntry, SessionManager } from "../session/index.ts";
import { recordAttempts, summaryCallbacks } from "./compaction-control.ts";
import { type Generation, userImages, userText } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";
import { isContextMessage, streamRequest } from "./request.ts";
import type { SessionRuntime } from "./runtime.ts";

type Commands = ExtensionCommandContextActions;
type NewOptions = Parameters<Commands["newSession"]>[0];
type SwitchOptions = Parameters<Commands["switchSession"]>[1];
type ForkOptions = Parameters<Commands["fork"]>[1];
type TreeOptions = Parameters<Commands["navigateTree"]>[1];
type AfterSwitch = ((ctx: ReplacedSessionContext) => Promise<void>) | undefined;

export class SessionOperations {
	private readonly runtime: SessionRuntime;
	constructor(runtime: SessionRuntime) {
		this.runtime = runtime;
	}

	private async withSession(cancelled: boolean, after: AfterSwitch): Promise<{ cancelled: boolean }> {
		if (!cancelled && after) await after(this.runtime.createReplacedSessionContext());
		return { cancelled };
	}

	async newSession(options?: NewOptions) {
		const cancelled = await this.runtime.replace("new", async (old, signal) => {
			const veto = await awaitPolicy(
				() => old.extensions.emit({ type: "session_before_switch", reason: "new" }),
				signal,
			);
			if (veto?.cancel || signal.aborted) return;
			const dir = old.session.getSessionDir();
			const settings = { parentSession: options?.parentSession };
			const session = dir ? SessionManager.create(old.cwd, dir, settings) : SessionManager.inMemory(old.cwd, settings);
			try {
				const setup = options?.setup;
				if (setup)
					await awaitPolicy(() => setup(session), signal, {
						onTimeout: (error) =>
							old.extensions.emitError({
								extensionPath: "<session callback>",
								event: "newSession.setup",
								error: error.message,
							}),
					});
				return session;
			} catch (error) {
				await session.close();
				throw error;
			}
		});
		return this.withSession(cancelled, options?.withSession);
	}

	async switchSession(path: string, options?: SwitchOptions) {
		const active = this.runtime.sessionFile;
		if (active && resolve(active) === resolve(path)) return this.withSession(false, options?.withSession);
		const cancelled = await this.runtime.replace("resume", async (old, signal) => {
			const veto = await awaitPolicy(
				() =>
					old.extensions.emit({
						type: "session_before_switch",
						reason: "resume",
						targetSessionFile: path,
					}),
				signal,
			);
			if (veto?.cancel || signal.aborted) return;
			await access(path);
			return SessionManager.open(path, old.session.getSessionDir() || undefined);
		});
		return this.withSession(cancelled, options?.withSession);
	}

	async fork(entryId: string, options?: ForkOptions) {
		const position = options?.position ?? "before";
		let draft: ReturnType<typeof editorDraft> | undefined;
		const cancelled = await this.runtime.replace("fork", async (old, signal) => {
			const entry = old.session.getEntry(entryId);
			if (!entry) throw new Error(`Unknown session entry ${entryId}`);
			const veto = await awaitPolicy(
				() => old.extensions.emit({ type: "session_before_fork", entryId, position }),
				signal,
			);
			if (veto?.cancel || signal.aborted) return;
			await old.writes.flush();
			const leaf = position === "at" ? entry.id : entry.parentId;
			if (
				position === "before" &&
				!veto?.skipConversationRestore &&
				entry.type === "message" &&
				entry.message.role === "user"
			)
				draft = editorDraft(entry.message);
			const source = old.session.getSessionFile();
			const dir = old.session.getSessionDir();
			if (source && dir && leaf && old.session.isPersisted() && (await SessionManager.preview(source))) {
				return SessionManager.forkBranchFrom(source, leaf, old.cwd, dir);
			}
			if (dir && !leaf) return SessionManager.create(old.cwd, dir, { parentSession: source });
			return SessionManager.inMemory(old.cwd, { parentSession: source }, leaf ? old.session.getBranch(leaf) : []);
		});
		return {
			...(await this.withSession(cancelled, options?.withSession)),
			...(cancelled ? {} : draft),
		};
	}

	reload = async () => {
		if (!this.runtime.isIdle) throw new Error("Cannot reload during session activity");
		await this.runtime.replace("reload", async (old) => old.session);
	};

	navigateTree = (targetId: string, options?: TreeOptions) =>
		this.runtime.operation(async (generation, signal) => {
			const session = generation.session;
			const target = session.getEntry(targetId);
			if (!target) throw new Error(`Unknown session entry ${targetId}`);
			const oldLeafId = session.getLeafId();
			const { entries, commonAncestorId } = collectEntriesForBranchSummary(session, oldLeafId, targetId);
			const result = await awaitPolicy(
				() =>
					generation.extensions.emit({
						type: "session_before_tree",
						signal,
						preparation: {
							targetId,
							oldLeafId,
							commonAncestorId,
							entriesToSummarize: entries,
							userWantsSummary: options?.summarize === true,
							customInstructions: options?.customInstructions,
							replaceInstructions: options?.replaceInstructions,
							label: options?.label,
						},
					}),
				signal,
			).catch((error: unknown) => {
				if (!signal.aborted) throw error;
			});
			await generation.writes.flush();
			if (result?.cancel || signal.aborted) return { cancelled: true, aborted: signal.aborted };
			const generated =
				!result?.summary && options?.summarize && entries.length
					? await this.summarizeBranch(generation, signal, entries, {
							customInstructions: result?.customInstructions ?? options.customInstructions,
							replaceInstructions: result?.replaceInstructions ?? options.replaceInstructions,
						})
					: undefined;
			const summary = result?.summary?.summary ?? generated?.summary;
			const details =
				result?.summary?.details ??
				(generated ? { readFiles: generated.readFiles, modifiedFiles: generated.modifiedFiles } : undefined);
			const attempts = generated?.attempts ?? [];
			const selected = target.type === "message" && target.message.role === "user" ? target.parentId : targetId;
			const label = result?.label ?? options?.label;
			return generation.writes.run(async () => {
				const leaf = session.getLeafId();
				if (
					signal.aborted ||
					generated?.aborted ||
					generated?.error ||
					!sameBranchAfterMetadata(session, oldLeafId, leaf)
				) {
					if (attempts.length) {
						await recordAttempts(generation, "branch_summary", attempts);
						moveTo(session, leaf);
					}
					if (signal.aborted || generated?.aborted) return { cancelled: true, aborted: true };
					throw generated?.budgetError ?? new Error(generated?.error ?? "Active branch changed during navigation");
				}
				let summaryEntry: Extract<SessionEntry, { type: "branch_summary" }> | undefined;
				if (summary !== undefined) {
					const id = await session.branchWithSummary(
						selected,
						summary,
						details,
						!!result?.summary,
						result?.summary?.usage,
						signal,
					);
					const entry = session.getEntry(id);
					if (entry?.type !== "branch_summary") throw new Error("Branch summary was not committed");
					summaryEntry = entry;
				} else moveTo(session, selected, signal);
				const labelTarget = session.getLeafId();
				if (label && labelTarget) await session.appendLabelChange(labelTarget, label);
				await recordAttempts(generation, "branch_summary", attempts);
				const newLeafId = session.getLeafId();
				generation.restoreSelection();
				generation.restoreTools();
				generation.notifyExtension({
					type: "session_tree",
					oldLeafId,
					newLeafId,
					summaryEntry,
					fromExtension: !!result?.summary,
				});
				const draft =
					target.type === "message" && target.message.role === "user" ? editorDraft(target.message) : undefined;
				return {
					cancelled: false,
					editorText: draft?.editorText,
					editorImages: draft?.editorImages,
					summaryEntry,
				};
			});
		});

	private async summarizeBranch(
		generation: Generation,
		signal: AbortSignal,
		entries: ReturnType<SessionManager["getBranch"]>,
		options: { customInstructions?: string; replaceInstructions?: boolean },
	) {
		const model = generation.model;
		if (!model) throw new Error("No model selected for branch summary");
		await generation.prepareModelRequests(signal);
		generation.machine.move("compacting");
		try {
			const existing = new Set(entries.map(({ id }) => id));
			const projected = generation
				.project()
				.entries.filter(({ sourceEntry }) => existing.has(sourceEntry.id))
				.flatMap(({ messages }) => messages)
				.filter(isContextMessage);
			// Labels and model changes need no summary, just like an empty branch.
			if (!projected.length) return undefined;
			return await generateBranchSummary(
				entries,
				{
					...options,
					model,
					signal,
					thinkingLevel: generation.thinking,
					reserveTokens: generation.settings.getBranchSummarySettings().reserveTokens,
					streamFn: (m, ctx, opts) =>
						streamRequest(generation, m, ctx, { ...opts, ...generation.summaryStreamOptions(m) }),
					retry: generation.settings.getRetrySettings(),
					callbacks: summaryCallbacks(generation),
				},
				projected,
			);
		} finally {
			generation.machine.move("preflight");
		}
	}
}

/** The chosen prompt as it goes back into the editor. */
function editorDraft(message: AgentMessage): { editorText: string; editorImages?: ImageContent[] } {
	const images = userImages(message);
	return { editorText: userText(message), ...(images.length ? { editorImages: images } : {}) };
}

function moveTo(session: SessionManager, target: string | null, signal?: AbortSignal): void {
	if (target) session.branch(target, signal);
	else session.resetLeaf(signal);
}

// Lifecycle handlers may append metadata to the outgoing branch without changing the navigation target.
function sameBranchAfterMetadata(session: SessionManager, original: string | null, leaf: string | null): boolean {
	while (leaf !== original) {
		const entry = leaf ? session.getEntry(leaf) : undefined;
		if (entry?.type !== "custom" && entry?.type !== "label" && entry?.type !== "session_info") return false;
		leaf = entry.parentId;
	}
	return true;
}
