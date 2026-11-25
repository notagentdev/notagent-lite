import { type Component, type Focusable, visibleWidth } from "@notagent-lite/tui";
import type { SessionInfo } from "../../session/index.ts";
import { blankRow, textRows, truncateLine } from "../text/layout.ts";
import { shortenHome } from "../text/paths.ts";
import { sanitizeLine } from "../text/sanitize.ts";
import { type DialogContext, framedRows, hintRows, keyHint, titleRows } from "./dialog-kit.ts";
import { ScrollList, type ScrollListStats } from "./scroll-list.ts";
import { SearchField } from "./search-field.ts";

export interface SessionSelectorOptions {
	/** Sessions of the current project. */
	readonly currentSessions: readonly SessionInfo[];
	/** Sessions of all projects; undefined while the host is still loading them. */
	readonly allSessions?: readonly SessionInfo[];
	readonly currentSessionPath?: string;
	/** The time relative ages are measured from, in epoch milliseconds. */
	readonly now: number;
	readonly homeDir?: string;
	readonly maxVisible?: number;
	readonly onSelect: (session: SessionInfo) => void;
	readonly onCancel: () => void;
	/** Deletes a session after the user confirmed; absent hides the action. */
	readonly onDelete?: (session: SessionInfo) => void;
	/** Starts renaming a session; absent hides the action. */
	readonly onRename?: (session: SessionInfo) => void;
}

type Scope = "current" | "all";
type SortMode = "recent" | "relevance";

const DEFAULT_MAX_VISIBLE = 10;

/**
 * The resume selector: sessions of the current project or of all projects, searchable (words and "quoted
 * phrases" over name, messages and directory), sorted by recency or relevance, optionally only named ones. Each
 * row shows the name or first message, the message count and a relative age; delete asks for confirmation.
 */
export class SessionSelector implements Component, Focusable {
	private readonly ctx: DialogContext;
	private readonly options: SessionSelectorOptions;
	private readonly search = new SearchField("Search:");
	private readonly list: ScrollList<SessionRow>;
	private currentSessions: readonly SessionRow[];
	private allSessions: readonly SessionRow[] | undefined;
	private scope: Scope = "current";
	private sort: SortMode = "recent";
	private namedOnly = false;
	private showPath = false;
	private confirmingDelete: SessionInfo | undefined;

	constructor(ctx: DialogContext, options: SessionSelectorOptions) {
		this.ctx = ctx;
		this.options = options;
		this.currentSessions = options.currentSessions.map(sessionRow);
		this.allSessions = options.allSessions?.map(sessionRow);
		this.list = new ScrollList(
			(session, selected, width) => this.row(session, selected, width),
			options.maxVisible ?? DEFAULT_MAX_VISIBLE,
		);
		this.applyFilter();
	}

	get stats(): ScrollListStats {
		return this.list.stats;
	}

	get focused(): boolean {
		return this.search.focused;
	}

	set focused(value: boolean) {
		this.search.focused = value;
	}

	/** Supplies the sessions of all projects once the host has loaded them. */
	setAllSessions(sessions: readonly SessionInfo[]): void {
		this.allSessions = sessions.map(sessionRow);
		this.applyFilter();
	}

	/** Removes a session from both lists, after it was deleted or moved. */
	removeSession(path: string): void {
		this.currentSessions = this.currentSessions.filter((row) => row.info.path !== path);
		this.allSessions = this.allSessions?.filter((row) => row.info.path !== path);
		this.applyFilter();
	}

	handleInput(data: string): void {
		const keys = this.ctx.keybindings;
		const selected = this.list.selectedItem()?.info;
		if (this.confirmingDelete) {
			if (keys.matches(data, "tui.select.confirm")) this.delete(this.confirmingDelete);
			else if (keys.matches(data, "tui.select.cancel")) this.confirmingDelete = undefined;
			return;
		}
		if (keys.matches(data, "tui.input.tab")) {
			this.scope = this.scope === "current" ? "all" : "current";
		} else if (keys.matches(data, "app.session.toggleSort")) {
			this.sort = this.sort === "recent" ? "relevance" : "recent";
		} else if (keys.matches(data, "app.session.toggleNamedFilter")) {
			this.namedOnly = !this.namedOnly;
		} else if (keys.matches(data, "app.session.togglePath")) {
			this.showPath = !this.showPath;
			return;
		} else if (keys.matches(data, "app.session.delete") && this.options.onDelete) {
			this.confirmingDelete = selected;
			return;
		} else if (
			keys.matches(data, "app.session.deleteNoninvasive") &&
			this.options.onDelete &&
			this.search.query() === ""
		) {
			this.confirmingDelete = selected;
			return;
		} else if (keys.matches(data, "app.session.rename") && this.options.onRename) {
			if (selected) this.options.onRename(selected);
			return;
		} else if (keys.matches(data, "tui.select.confirm")) {
			if (selected) this.options.onSelect(selected);
			return;
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.options.onCancel();
			return;
		} else if (this.list.handleNavigation(this.ctx, data) || !this.search.handleInput(data)) {
			return;
		}
		this.applyFilter();
	}

	render(width: number): string[] {
		const { theme } = this.ctx;
		const loading = this.scope === "all" && this.allSessions === undefined;
		const scope =
			this.scope === "current"
				? `${theme.fg("accent", "◉ Current folder")}${theme.fg("muted", " | ○ All")}`
				: `${theme.fg("muted", "○ Current folder | ")}${theme.fg("accent", loading ? "◉ All (loading…)" : "◉ All")}`;
		const modes = `${theme.fg("muted", "  Sort: ")}${theme.fg("accent", this.sort)}${theme.fg("muted", "  Name: ")}${theme.fg("accent", this.namedOnly ? "named" : "all")}`;
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, "Resume session", width),
			...textRows(scope + modes, 1, width),
			...this.search.render(this.ctx, width),
			blankRow(width),
			...this.list.render(this.ctx, width, loading ? "Loading sessions…" : "No sessions found"),
			blankRow(width),
			...this.hints(width),
		]);
	}

	invalidate(): void {
		// Nothing is cached beyond the filtered list, which does not depend on the width or theme.
	}

	private hints(width: number): string[] {
		if (this.confirmingDelete) {
			const confirm = `Delete session? ${keyHint(this.ctx, "tui.select.confirm", "confirm")} · ${keyHint(this.ctx, "tui.select.cancel", "cancel")}`;
			return textRows(this.ctx.theme.fg("error", confirm), 1, width);
		}
		return hintRows(
			[
				keyHint(this.ctx, "tui.select.confirm", "resume"),
				keyHint(this.ctx, "tui.input.tab", "scope"),
				keyHint(this.ctx, "app.session.toggleSort", "sort"),
				keyHint(this.ctx, "app.session.toggleNamedFilter", "named"),
				keyHint(this.ctx, "app.session.togglePath", "path"),
				...(this.options.onDelete ? [keyHint(this.ctx, "app.session.delete", "delete")] : []),
				...(this.options.onRename ? [keyHint(this.ctx, "app.session.rename", "rename")] : []),
				keyHint(this.ctx, "tui.select.cancel", "cancel"),
			],
			width,
		);
	}

	private delete(session: SessionInfo): void {
		this.confirmingDelete = undefined;
		this.options.onDelete?.(session);
		this.removeSession(session.path);
	}

	private applyFilter(): void {
		const source = this.scope === "current" ? this.currentSessions : (this.allSessions ?? []);
		const terms = parseSearchTerms(this.search.query());
		const scored = source
			.filter((row) => !this.namedOnly || row.named)
			.map((row) => ({ row, score: relevance(row, terms) }))
			.filter((entry) => entry.score > 0 || terms.length === 0);
		scored.sort((a, b) =>
			this.sort === "relevance" && a.score !== b.score
				? b.score - a.score
				: b.row.info.modified.getTime() - a.row.info.modified.getTime(),
		);
		const selectedPath = this.list.selectedItem()?.info.path;
		this.list.setItems(
			scored.map((entry) => entry.row),
			(row) => row.info.path === selectedPath,
		);
	}

	private row(row: SessionRow, selected: boolean, width: number): string {
		const { theme } = this.ctx;
		const { homeDir } = this.options;
		const session = row.info;
		const right = [
			this.showPath ? shortenHome(row.path, homeDir) : undefined,
			this.scope === "all" && row.cwd ? shortenHome(row.cwd, homeDir) : undefined,
			`${session.messageCount} ${formatAge(this.options.now - session.modified.getTime())}`,
		]
			.filter((part) => part !== undefined)
			.join(" ");
		const cursor = selected ? theme.fg("accent", "› ") : "  ";
		const available = Math.max(10, width - 3 - visibleWidth(right) - 2);
		let text = truncateLine(row.title, available);
		if (session.path === this.options.currentSessionPath) text = theme.fg("accent", text);
		else if (row.named) text = theme.fg("warning", text);
		if (selected) text = theme.bold(text);
		const left = ` ${cursor}${text}`;
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
		const line = `${left}${" ".repeat(gap)}${theme.fg("dim", right)}`;
		return selected ? theme.bg("selectedBg", line) : line;
	}
}

/** Words and "quoted phrases", lower-cased. */
function parseSearchTerms(query: string): string[] {
	const terms: string[] = [];
	for (const match of query.toLowerCase().matchAll(/"([^"]*)"|(\S+)/g)) {
		const term = (match[1] ?? match[2] ?? "").trim();
		if (term !== "") terms.push(term);
	}
	return terms;
}

/** A session with its texts neutralised once, where it enters the selector; `info` is handed back as given. */
interface SessionRow {
	readonly info: SessionInfo;
	readonly title: string;
	readonly path: string;
	readonly cwd: string;
	readonly named: boolean;
	/** Lower-cased search fields. */
	readonly name: string;
	readonly first: string;
	readonly rest: string;
}

function sessionRow(info: SessionInfo): SessionRow {
	const name = sanitizeLine(info.name ?? "").trim();
	const first = sanitizeLine(info.firstMessage).trim();
	const cwd = sanitizeLine(info.cwd);
	return {
		info,
		title: name || first,
		path: sanitizeLine(info.path),
		cwd,
		named: name !== "",
		name: name.toLowerCase(),
		first: first.toLowerCase(),
		rest: `${sanitizeLine(info.allMessagesText)} ${cwd}`.toLowerCase(),
	};
}

/** Zero unless every term occurs; then hits in the name count most, then in the first message, then elsewhere. */
function relevance(row: SessionRow, terms: readonly string[]): number {
	if (terms.length === 0) return 1;
	let score = 0;
	for (const term of terms) {
		if (row.name.includes(term)) score += 3;
		else if (row.first.includes(term)) score += 2;
		else if (row.rest.includes(term)) score += 1;
		else return 0;
	}
	return score;
}

/** `now`, `5m`, `3h`, `2d`, `1w`, `4mo`, `1y`. */
export function formatAge(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	const hours = Math.floor(ms / 3_600_000);
	const days = Math.floor(ms / 86_400_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (hours < 24) return `${hours}h`;
	if (days < 7) return `${days}d`;
	if (days < 30) return `${Math.floor(days / 7)}w`;
	if (days < 365) return `${Math.floor(days / 30)}mo`;
	return `${Math.floor(days / 365)}y`;
}
