import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Component } from "@notagent-lite/tui";
import type { ToolRenderContext } from "../../../extensions/index.ts";
import { BODY_COLUMN } from "../../primitives/tool-header.ts";
import { appendRows, blankRow, type FittedRow, fitLines, textRows, wrapText } from "../../text/layout.ts";
import { oneLine, sanitizeText } from "../../text/sanitize.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem, ToolResultData } from "../items.ts";
import { expandHint, resultText } from "./parts.ts";
import { type ToolBlockParts, toolBlock } from "./tool-shell.ts";

/**
 * Tools without a built-in look: a definition's `renderCall` goes into the heading row and its `renderResult` into
 * the body; without a call renderer the first result line is hoisted beside the heading. `renderShell: "self"`
 * tools draw their own framing, so they get no heading. A tool without any definition shows its argument JSON
 * when expanded.
 */
export function renderGenericTool(item: ToolItem, state: EntryState, ctx: RenderContext): FittedRow[] {
	const renderers = item.renderers;
	const failures = new Failures(item.toolName, ctx);
	const context = rendererContext(item, state, ctx);
	const call = renderers?.renderCall
		? failures.guard("renderCall", () => renderers.renderCall?.(item.args, ctx.theme, context.call))
		: undefined;
	state.extension.call = call;
	const result =
		item.result && renderers?.renderResult
			? failures.guard("renderResult", () =>
					renderers.renderResult?.(
						toolResultOf(item.result),
						{ expanded: ctx.expanded, isPartial: item.partial },
						ctx.theme,
						context.result,
					),
				)
			: undefined;
	state.extension.result = result;
	const callRows = call ? (width: number) => failures.renderComponent("renderCall", call, width) : undefined;
	const resultRows = resultRenderer(item, ctx, result, failures);
	if (renderers?.renderShell === "self") {
		const rows = [blankRow(ctx.width)];
		appendRows(rows, fitLines(callRows?.(ctx.width) ?? [], ctx.width, ctx.rowFitStats));
		if (result)
			appendRows(
				rows,
				fitLines(failures.renderComponent("renderResult", result, ctx.width), ctx.width, ctx.rowFitStats),
			);
		appendRows(rows, failures.rows());
		return rows;
	}
	const parts: ToolBlockParts = { call: callRows, result: resultRows, trailer: argumentRows(item, ctx) };
	const rows = toolBlock(item, state, ctx, parts);
	// Component failures are known only after the block has rendered the components.
	appendRows(rows, failures.rows());
	return rows;
}

/** The complete result as the agent produced it: content, details, structured content (an explicit null too), usage. */
function toolResultOf(result: ToolResultData | undefined): AgentToolResult<unknown> {
	const toolResult: AgentToolResult<unknown> = { content: [...(result?.content ?? [])], details: result?.details };
	if (result?.structuredContent !== undefined) toolResult.structuredContent = result.structuredContent;
	if (result?.usage !== undefined) toolResult.usage = result.usage;
	return toolResult;
}

/**
 * The result's component, or its text output in `toolOutput` without a visibly empty first line. Collapsed, the
 * text shows its first lines and a hint, so a huge result from any tool stays a few rows.
 */
function resultRenderer(
	item: ToolItem,
	ctx: RenderContext,
	component: Component | undefined,
	failures: Failures,
): ToolBlockParts["result"] {
	if (component) return (width) => failures.renderComponent("renderResult", component, width);
	const output = resultText(item.result).replace(/^[ \t]*\n/, "");
	if (output.trim() === "") return undefined;
	return (width) => outputRows(ctx, output, width);
}

const COLLAPSED_LINES = 10;

function outputRows(ctx: RenderContext, output: string, width: number): string[] {
	const lines = output.split("\n");
	const rows: string[] = [];
	let used = 0;
	for (const line of lines) {
		if (!ctx.expanded && rows.length >= COLLAPSED_LINES) break;
		appendRows(rows, wrapText(ctx.theme.fg("toolOutput", line), width));
		used++;
	}
	if (ctx.expanded || used === lines.length) return rows;
	rows.length = Math.min(rows.length, COLLAPSED_LINES);
	rows.push(expandHint(ctx.theme, `... (${lines.length - used} more lines,`, ctx.keys.expand));
	return rows;
}

/**
 * Failures of an extension's renderers for one row: a throw while creating or rendering a component becomes a
 * failure line naming the tool, is reported to the host once, and never breaks the transcript.
 */
class Failures {
	private readonly toolName: string;
	private readonly ctx: RenderContext;
	private readonly messages = new Set<string>();

	constructor(toolName: string, ctx: RenderContext) {
		this.toolName = toolName;
		this.ctx = ctx;
	}

	guard(stage: string, create: () => Component | undefined): Component | undefined {
		try {
			return create();
		} catch (error) {
			this.record(stage, error);
			return undefined;
		}
	}

	renderComponent(stage: string, component: Component, width: number): readonly string[] {
		try {
			return component.render(width);
		} catch (error) {
			this.record(stage, error);
			return [];
		}
	}

	rows(): FittedRow[] {
		const rows: FittedRow[] = [];
		for (const message of this.messages) {
			appendRows(
				rows,
				textRows(this.ctx.theme.fg("error", message), BODY_COLUMN, this.ctx.width, this.ctx.rowFitStats),
			);
		}
		return rows;
	}

	private record(stage: string, error: unknown): void {
		const source = `${oneLine(this.toolName)} ${stage}`;
		const message = `${source} failed: ${oneLine(sanitizeText(error instanceof Error ? error.message : String(error)))}`;
		if (this.messages.has(message)) return;
		this.messages.add(message);
		this.ctx.reportError(source, error);
	}
}

/** For a tool with no definition, the pretty-printed arguments after a blank row when expanded. */
function argumentRows(item: ToolItem, ctx: RenderContext): FittedRow[] {
	if (item.renderers !== undefined || !ctx.expanded || Object.keys(item.args).length === 0) return [];
	const json = JSON.stringify(item.args, null, 2);
	return [blankRow(ctx.width), ...textRows(json, BODY_COLUMN, ctx.width, ctx.rowFitStats)];
}

/** The contexts handed to `renderCall` and `renderResult`, each with its own `lastComponent`. */
function rendererContext(
	item: ToolItem,
	state: EntryState,
	ctx: RenderContext,
): { call: ToolRenderContext; result: ToolRenderContext } {
	const base: Omit<ToolRenderContext, "lastComponent"> = {
		args: item.args,
		toolCallId: item.toolCallId,
		invalidate: state.invalidate,
		state: state.extension.state,
		cwd: ctx.env.cwd,
		executionStarted: item.status !== "queued",
		argsComplete: item.argsComplete,
		isPartial: item.partial,
		expanded: ctx.expanded,
		showImages: ctx.env.showImages,
		isError: item.result?.isError ?? false,
		durationMs: item.durationMs,
		outputPad: ctx.env.outputPad,
		keyText: ctx.hints.keyText,
		keyHint: ctx.hints.keyHint,
	};
	return {
		call: { ...base, lastComponent: state.extension.call },
		result: { ...base, lastComponent: state.extension.result },
	};
}
