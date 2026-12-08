import { formatTokenCount } from "../../text/format.ts";
import type { FittedRow } from "../../text/layout.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { resultText, wrapRows } from "./parts.ts";
import { toolBlock } from "./tool-shell.ts";

/**
 * A `read` of a loaded skill's file: `● Skill (name)`, then `loaded N tokens` once the text arrived, or the error.
 * Expanded, the loaded text in place of the token count.
 */
export function renderSkillTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const { theme } = ctx;
	const skill = item.skill;
	const result = item.result;
	const text = resultText(result);
	const body =
		result === undefined || item.partial
			? undefined
			: result.isError
				? theme.fg("error", text)
				: ctx.expanded
					? theme.fg("toolOutput", text)
					: theme.fg("muted", `loaded ${formatTokenCount(skill?.tokens ?? 0)} tokens`);
	return toolBlock({ ...item, toolName: "skill" }, state, ctx, {
		call: (width) => wrapRows(theme.fg("accent", skill?.name ?? ""), width),
		result: body === undefined ? undefined : (width) => wrapRows(body, width),
	});
}
