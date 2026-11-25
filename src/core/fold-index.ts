import { FoldAnalysis, foldReplacements } from "../fold/index.ts";
import type { SessionEntry, SessionManager, SessionProjection, SessionProjectionView } from "../session/index.ts";

/** Supplies FoldAnalysis with a stable prefix length without copying its append-only backing array. */
function branchSnapshot(branch: SessionEntry[]): readonly SessionEntry[] {
	const length = branch.length;
	return new Proxy(branch, {
		get(target, key, receiver) {
			if (key === "length") return length;
			if (typeof key === "string" && /^\d+$/.test(key) && Number(key) >= length) return undefined;
			return Reflect.get(target, key, receiver);
		},
	});
}

export class SessionFoldIndex {
	private readonly session: SessionManager;
	private readonly index = new FoldAnalysis();
	private branch: SessionEntry[] = [];
	private leaf: string | null = null;
	private foldSet?: FoldAnalysis["folds"];
	private lastFold?: FoldAnalysis["events"][number];
	private currentReplacements: ReturnType<typeof foldReplacements> = [];
	private overlay?: {
		raw: SessionProjectionView;
		processed: number;
		projection: SessionProjection;
	};

	constructor(session: SessionManager) {
		this.session = session;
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
			for (const entry of suffix.reverse()) this.branch.push(entry);
		} else {
			this.branch = this.session.getBranch();
			this.overlay = undefined;
		}
		this.index.update(branchSnapshot(this.branch));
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
		const { projection } = this.overlay;
		// All new raw entries are beyond the fixed folded ranges. Reuse their validated
		// projected contributions, including metadata which invalidates the manager overlay.
		for (const entry of raw.entries.slice(this.overlay.processed)) {
			projection.entries.push(entry);
			projection.messages.push(...entry.messages);
		}
		this.overlay.processed = raw.entries.length;
		projection.model = raw.model;
		projection.thinkingLevel = raw.thinkingLevel;
		return projection;
	}
}
