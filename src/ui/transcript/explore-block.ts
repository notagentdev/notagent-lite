import { type DotState, dotHeading, statusDot } from "../primitives/dot.ts";
import { formatLiveDuration, formatPreciseDuration, pluralize } from "../text/format.ts";
import { blankRow, type FittedRow, fitLine } from "../text/layout.ts";
import { oneLine } from "../text/sanitize.ts";
import type { RenderContext } from "./context.ts";
import type { ExploreEntry, ExploreItem, ExploreTotals } from "./items.ts";

const COLLAPSED_ENTRIES = 4;

/**
 * The block that groups `read`, `grep`, `find` and `ls` calls: `● Exploring (1s)` (`Explored` once closed and
 * complete), one row per call, a summary, and when there are more than four calls the last four with `...` and
 * an expand hint. Expanded, the heading loses its dot and every call gets its own. Rows are cut, never wrapped.
 */
export function renderExploreBlock(item: ExploreItem, ctx: RenderContext): FittedRow[] {
	const { theme, width } = ctx;
	const label = isExploreSettled(item) ? "Explored" : "Exploring";
	const runtime = exploreRuntime(item, label, ctx.frame.now);
	const runtimeText = runtime === undefined ? "" : theme.fg("muted", ` (${runtime})`);
	const many = item.entries.length > COLLAPSED_ENTRIES;
	const rows: string[] = [];
	if (ctx.expanded) {
		rows.push(`  ${theme.fg("muted", label)}${runtimeText}`);
		for (const entry of item.entries)
			rows.push(`${statusDot(theme, entry.status, ctx.frame.blinkOn)} ${entryText(ctx, entry)}`);
	} else {
		rows.push(dotHeading(theme, label, exploreState(item), ctx.frame.blinkOn) + runtimeText);
		if (many) rows.push("  ...");
		for (const entry of item.entries.slice(-COLLAPSED_ENTRIES)) rows.push(`  ${entryText(ctx, entry)}`);
	}
	rows.push(`  ${theme.fg("muted", summary(exploreTotals(item)))}`);
	if (many) {
		const hint = ctx.expanded
			? "(ctrl+o to collapse)"
			: `(${item.entries.length - COLLAPSED_ENTRIES} more, ctrl+o to expand)`;
		rows.push(`  ${theme.fg("muted", hint)}`);
	}
	return [blankRow(width), ...rows.map((row) => fitLine(row, width, ctx.rowFitStats))];
}

/** Closed and every call completed, or loaded from a session. */
export function isExploreSettled(item: ExploreItem): boolean {
	const { queued, running } = exploreTotals(item);
	return item.replayed || (!item.open && queued === 0 && running === 0);
}

/**
 * Running while a started call is incomplete or the open block has started calls; then error when a call failed,
 * success once settled, queued otherwise.
 */
export function exploreState(item: ExploreItem): DotState {
	const { queued, running, failed } = exploreTotals(item);
	if (!item.replayed && (running > 0 || (item.open && queued < item.entries.length))) return "running";
	if (failed > 0) return "error";
	return isExploreSettled(item) ? "success" : "queued";
}

export function exploreTotals(item: ExploreItem): ExploreTotals {
	if (item.totals) return item.totals;
	const counts = { searches: 0, reads: 0, listings: 0, failed: 0, queued: 0, running: 0 };
	for (const { toolName, status } of item.entries) {
		if (toolName === "read") counts.reads++;
		else if (toolName === "ls") counts.listings++;
		else counts.searches++;
		if (status === "error") counts.failed++;
		else if (status === "queued" || status === "running") counts[status]++;
	}
	return counts;
}

function exploreRuntime(item: ExploreItem, label: string, now: number): string | undefined {
	if (item.replayed) return undefined;
	if (label === "Explored") return item.durationMs === undefined ? undefined : formatPreciseDuration(item.durationMs);
	return item.startedAt === undefined ? undefined : formatLiveDuration(now - item.startedAt);
}

function entryText(ctx: RenderContext, entry: ExploreEntry): string {
	const { theme } = ctx;
	const { label, detail, range } = describeEntry(entry);
	return `${theme.fg("muted", label)} ${theme.fg("toolTitle", detail)}${range}`;
}

function describeEntry(entry: ExploreEntry): { label: string; detail: string; range: string } {
	const text = (...names: string[]) => {
		for (const name of names) {
			const value = entry.args[name];
			if (typeof value === "string") return oneLine(value);
		}
		return "";
	};
	switch (entry.toolName) {
		case "read":
			return { label: "Read", detail: basename(text("path", "file_path")), range: readRange(entry.args) };
		case "grep":
			return { label: "Searched text", detail: text("pattern"), range: "" };
		case "find":
			return { label: "Searched files", detail: text("pattern"), range: "" };
		case "ls":
			return { label: "Listed", detail: text("path") || ".", range: "" };
	}
}

/** ` L{start}-{end}` from `offset` / `limit`, ` L{start}-` without a limit, nothing when neither is given. */
function readRange(args: Readonly<Record<string, unknown>>): string {
	const offset = typeof args.offset === "number" ? args.offset : undefined;
	const limit = typeof args.limit === "number" ? args.limit : undefined;
	if (offset === undefined && limit === undefined) return "";
	const start = offset !== undefined && offset > 0 ? offset : 1;
	return limit === undefined ? ` L${start}-` : ` L${start}-${start + limit - 1}`;
}

function basename(path: string): string {
	return (
		path
			.split(/[\\/]/)
			.filter((part) => part !== "")
			.pop() ?? path
	);
}

function summary({ searches, reads, listings, failed }: ExploreTotals): string {
	return [
		searches > 0 ? pluralize(searches, "search", "searches") : "",
		reads > 0 ? pluralize(reads, "read", "reads") : "",
		listings > 0 ? pluralize(listings, "listing", "listings") : "",
		failed > 0 ? `${failed} failed` : "",
	]
		.filter((part) => part !== "")
		.join(", ");
}
