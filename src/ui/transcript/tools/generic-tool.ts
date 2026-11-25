import type { Component } from "@better-pi/tui";
import type { ToolRenderContext } from "../../../extensions/types.ts";
import { BODY_COLUMN } from "../../primitives/tool-header.ts";
import { blankRow, textRows } from "../../text/layout.ts";
import { sanitizeText } from "../../text/sanitize.ts";
import type { RenderContext } from "../context.ts";
import type { EntryState } from "../entry-state.ts";
import type { ToolItem } from "../items.ts";
import { resultText, wrapRows } from "./parts.ts";
import { type ToolBlockParts, toolBlock } from "./tool-shell.ts";

/**
 * Tools without a built-in look: a definition's `renderCall` goes into the heading row and its `renderResult` into
 * the body; without a call renderer the first result line is hoisted beside the heading. `renderShell: "self"`
 * tools draw their own framing, so they get no heading. A tool without any definition shows its argument JSON
 * when expanded.
 */
export function renderGenericTool(item: ToolItem, state: EntryState, ctx: RenderContext): string[] {
	const renderers = item.renderers;
	const failures: string[] = [];
	const context = rendererContext(item, state, ctx);
	const call = renderers?.renderCall
		? guard(failures, "renderCall", () => renderers.renderCall?.(item.args, ctx.theme, context.call))
		: undefined;
	state.extension.call = call;
	const result =
		item.result && renderers?.renderResult
			? guard(failures, "renderResult", () =>
					renderers.renderResult?.(
						{ content: [...(item.result?.content ?? [])], details: item.result?.details },
						{ expanded: ctx.expanded, isPartial: item.partial },
						ctx.theme,
						context.result,
					),
				)
			: undefined;
	state.extension.result = result;
	const failureRows = failures.flatMap((failure) =>
		textRows(ctx.theme.fg("error", sanitizeText(failure)), BODY_COLUMN, ctx.width),
	);
	if (renderers?.renderShell === "self") {
		return [
			blankRow(ctx.width),
			...(call?.render(ctx.width) ?? []),
			...(result?.render(ctx.width) ?? []),
			...failureRows,
		];
	}
	const resultRows = resultRenderer(item, ctx, result);
	const trailer = [...argumentRows(item, ctx), ...failureRows];
	return toolBlock(
		item,
		state,
		ctx,
		call ? { call: (width) => call.render(width), result: resultRows, trailer } : { result: resultRows, trailer },
	);
}

/** The result's component, or its text output in `toolOutput` without a visibly empty first line. */
function resultRenderer(
	item: ToolItem,
	ctx: RenderContext,
	component: Component | undefined,
): ToolBlockParts["result"] {
	if (component) return (width) => component.render(width);
	const output = resultText(item.result).replace(/^[ \t]*\n/, "");
	if (output.trim() === "") return undefined;
	return (width) => wrapRows(ctx.theme.fg("toolOutput", output), width);
}

/** For a tool with no definition, the pretty-printed arguments after a blank row when expanded. */
function argumentRows(item: ToolItem, ctx: RenderContext): string[] {
	if (item.renderers !== undefined || !ctx.expanded || Object.keys(item.args).length === 0) return [];
	const json = sanitizeText(JSON.stringify(item.args, null, 2));
	return [blankRow(ctx.width), ...textRows(json, BODY_COLUMN, ctx.width)];
}

/** Calls an extension renderer; a throw becomes a visible failure line instead of breaking the transcript. */
function guard(failures: string[], name: string, render: () => Component | undefined): Component | undefined {
	try {
		return render();
	} catch (error) {
		failures.push(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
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
