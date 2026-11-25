import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { FOLD_REMINDER_TYPE, FoldAnalysis, foldReplacements } from "../fold/index.ts";
import type { SessionEntry, SessionManager, SessionProjection, SessionProjectionView } from "../session/index.ts";
import { estimateTokens } from "../session/index.ts";
import { projectSystemMessage } from "./request.ts";

export function withoutContextFolding(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter((message) => message.role !== "custom" || message.customType !== FOLD_REMINDER_TYPE);
}

type ProjectionOverlay = { raw: SessionProjectionView; processed: number; projection: SessionProjection };

function appendOverlay(overlay: ProjectionOverlay, transform?: typeof withoutContextFolding): SessionProjection {
	const { raw, projection } = overlay;
	for (const entry of raw.entries.slice(overlay.processed)) {
		const projected = transform ? { ...entry, messages: transform(entry.messages) } : entry;
		projection.entries.push(projected);
		projection.messages.push(...projected.messages);
	}
	overlay.processed = raw.entries.length;
	projection.model = raw.model;
	projection.thinkingLevel = raw.thinkingLevel;
	return projection;
}

export class SessionFoldIndex {
	private readonly session: SessionManager;
	private readonly index = new FoldAnalysis();
	private leaf: string | null = null;
	private hidden: ReadonlySet<string> = new Set();
	private foldSet?: FoldAnalysis["folds"];
	private lastFold?: FoldAnalysis["events"][number];
	private currentReplacements: ReturnType<typeof foldReplacements> = [];
	private overlay?: ProjectionOverlay;
	private unfoldedOverlay?: ProjectionOverlay;

	constructor(session: SessionManager) {
		this.session = session;
	}

	setSystemProjection(hidden: ReadonlySet<string>, forced: boolean): void {
		this.index.setForcedSystem(forced);
		if (
			this.hidden === hidden ||
			(this.hidden.size === hidden.size && [...hidden].every((name) => this.hidden.has(name)))
		)
			return;
		this.hidden = hidden;
		this.index.setSystemEstimator((message) => estimateTokens(projectSystemMessage(message, hidden)));
	}

	analysis(): FoldAnalysis {
		const leaf = this.session.getLeafId();
		if (this.leaf === leaf) return this.index;
		const suffix: SessionEntry[] = [];
		let cursor = leaf;
		while (cursor !== null && cursor !== this.leaf && this.index.indexOf(cursor) === undefined) {
			const entry = this.session.getEntry(cursor);
			if (!entry) break;
			suffix.push(entry);
			cursor = entry.parentId;
		}
		if (cursor === this.leaf) {
			this.index.append(suffix.reverse());
		} else {
			this.index.reset(this.session.getBranch());
			this.overlay = undefined;
		}
		this.leaf = leaf;
		return this.index;
	}

	replacements() {
		const analysis = this.analysis();
		// Updates append to the event log; structural rebuilds replace both arrays.
		const lastFold = analysis.events.at(-1);
		if (this.foldSet !== analysis.folds || this.lastFold !== lastFold) {
			this.foldSet = analysis.folds;
			this.lastFold = lastFold;
			this.currentReplacements = foldReplacements(analysis);
			this.overlay = undefined;
		}
		return this.currentReplacements;
	}

	project(): SessionProjectionView {
		const replacements = this.replacements();
		const raw = this.session.getProjectionView();
		if (!replacements.length) return raw;
		if (this.overlay?.raw !== raw) {
			const folded = this.session.getProjectionView(replacements);
			this.overlay = {
				raw,
				processed: raw.entries.length,
				projection: { ...folded, entries: folded.entries.slice(), messages: folded.messages.slice() },
			};
		}
		return appendOverlay(this.overlay);
	}

	unfolded(): SessionProjectionView {
		const raw = this.session.getProjectionView();
		if (this.unfoldedOverlay?.raw !== raw) {
			this.unfoldedOverlay = {
				raw,
				processed: 0,
				projection: { ...raw, entries: [], messages: [] },
			};
		}
		return appendOverlay(this.unfoldedOverlay, withoutContextFolding);
	}
}
