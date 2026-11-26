import { badgeHeading } from "../primitives/dot.ts";
import { formatThousands } from "../text/format.ts";
import { blankRow, type FittedRow, fitLines, textRows } from "../text/layout.ts";
import type { RenderContext } from "./context.ts";
import type { EntryState } from "./entry-state.ts";
import type { BranchSummaryItem, CompactionItem, SkillItem } from "./items.ts";
import { MESSAGE_BODY } from "./markdown-styles.ts";

/** `● Compaction Compacted from 12,345 → 3,456 tokens (ctrl+o to expand)`, or the header and the summary. */
export function renderCompaction(item: CompactionItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const tokens =
		item.tokensAfter === undefined
			? formatThousands(item.tokensBefore)
			: `${formatThousands(item.tokensBefore)} → ${formatThousands(item.tokensAfter)}`;
	const detail = `Compacted from ${tokens} tokens`;
	return messageBlock(ctx, state, "compaction", detail, `**${detail}**\n\n${item.summary}`);
}

/** `● Branch Branch summary (ctrl+o to expand)`, or the header and `**Branch Summary**` with the summary. */
export function renderBranchSummary(item: BranchSummaryItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	return messageBlock(ctx, state, "branch", "Branch summary", `**Branch Summary**\n\n${item.summary}`);
}

/** `● Skill <name> (ctrl+o to expand)`, or the header and `**<name>**` with the skill content. */
export function renderSkill(item: SkillItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const { theme, width } = ctx;
	const name = item.name;
	if (!ctx.expanded) {
		const row = `${badgeHeading(theme, "skill")} ${theme.fg("customMessageText", name)}${theme.fg("dim", ` (${ctx.keys.expand} to expand)`)}`;
		return [blankRow(width), ...textRows(row, 0, width, ctx.rowFitStats)];
	}
	return expandedBlock(ctx, state, "skill", `**${name}**\n\n${item.content}`);
}

function messageBlock(ctx: RenderContext, state: EntryState, label: string, detail: string, body: string): FittedRow[] {
	const { theme, width } = ctx;
	if (ctx.expanded) return expandedBlock(ctx, state, label, body);
	const hint =
		theme.fg("customMessageText", `${detail} (`) +
		theme.fg("dim", ctx.keys.expand) +
		theme.fg("customMessageText", " to expand)");
	return [blankRow(width), ...textRows(`${badgeHeading(theme, label)} ${hint}`, 0, width, ctx.rowFitStats)];
}

function expandedBlock(ctx: RenderContext, state: EntryState, label: string, body: string): FittedRow[] {
	const { theme, width } = ctx;
	const markdown = state.markdown("body", MESSAGE_BODY).renderRows(theme, body, false, width);
	return [
		blankRow(width),
		...textRows(badgeHeading(theme, label), 0, width, ctx.rowFitStats),
		...fitLines(markdown, width, ctx.rowFitStats),
	];
}
