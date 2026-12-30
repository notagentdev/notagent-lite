/** The host bridge, loaded lazily on the first code mode call. */
import type { AgentTool, AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent, Usage } from "@earendil-works/pi-ai";
import {
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	loadQuickJSWasm,
	parseCodemodeSource,
	renderToolSample,
} from "@earendil-works/pi-codemode";
import type { ExtensionToolContext } from "../extensions/index.ts";
import { combineUsage, fileChangesOf } from "../tools/index.ts";
import {
	CODEMODE_WORKER_WAIT_MS,
	maxCodemodeWorkers,
	releaseCodemodeWorker,
	reserveCodemodeWorker,
} from "./admission.ts";
import { scriptDiscovery } from "./discovery.ts";
import { createModelGlobals } from "./models.ts";
import {
	DEFAULT_MAX_OUTPUT_TOKENS,
	ERROR_PREVIEW_CHARS,
	formatError,
	formatOutput,
	joinAdjacentText,
	saveImages,
	truncateOutput,
	truncateText,
	valueText,
} from "./output.ts";
import {
	type CodemodeNestedCall,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	getCodemodeCallableTools,
	toCodemodeDeclaration,
} from "./tool.ts";

const ARGS_PREVIEW_CHARS = 200;
const LIVE_CALLS = 32;
const MAX_CALLS = 256;
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

function previewArgs(args: unknown): string {
	return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/**
 * The value a script receives for a nested call: a tool that declares
 * `outputSchema` resolves to its `structuredContent`, also for error results that carry one (such
 * as MCP results with `isError`); any other tool resolves to its text content. Other failures
 * reject with the tool's error text.
 */
function toScriptValue(tool: AgentTool, outcome: AgentToolCallOutcome): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) return result.structuredContent;
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

/**
 * Run one script. Without a session context (a plain Agent or a direct call) scripts cannot call
 * tools, `store()` starts empty, and writes are dropped.
 */
export async function executeCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const startedAt = performance.now();
	const { code, options: sourceOptions } = parseCodemodeSource(input.code);
	const calls: CodemodeNestedCall[] = [];
	let callCount = 0;
	// Usage of the script's `models.*` calls. Nested tool calls report theirs through the session.
	let modelUsage: Usage | undefined;
	// Images returned by `models.generateImages()`, to notice a script that never shows them.
	let generatedImages = 0;
	const addGeneratedImages = (count: number) => {
		generatedImages += count;
	};
	const addModelUsage = (usage: Usage) => {
		modelUsage = modelUsage ? combineUsage(modelUsage, usage) : usage;
	};

	const snapshot = (): CodemodeToolDetails => ({ calls: calls.map((call) => ({ ...call })), callCount });
	let live = true;
	const publish = () => {
		if (live) {
			onUpdate?.({
				content: [],
				details: {
					calls: calls.slice(-LIVE_CALLS).map((call) => ({ ...call })),
					callCount,
				},
			});
		}
	};
	const addCall = (record: CodemodeNestedCall) => {
		if (calls.length === MAX_CALLS) calls.shift();
		calls.push(record);
		callCount++;
		publish();
	};
	// Show the script as running before its first nested call, so the row's timer starts.
	publish();

	const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
	// ALL_TOOLS entries carry the declaration.
	const metadata = new Map(options.getAllTools?.().map((tool) => [tool.name, tool]));
	const samples = new Map(
		callable.map((tool) => [
			tool.name,
			renderToolSample(toCodemodeDeclaration(tool, metadata.get(tool.name)?.promptGuidelines)),
		]),
	);
	let nestedCalls = 0;
	const discovery = scriptDiscovery(ctx, callable, options);
	const run = async (name: string, args: unknown, callSignal: AbortSignal, known?: AgentTool) => {
		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${++nestedCalls}`,
			name,
			args: previewArgs(args),
			status: "running",
		};
		addCall(record);
		const start = performance.now();
		try {
			if (!ctx) throw new Error("Tool calls need a session");
			const tool = known ?? (await discovery.resolve(name, callSignal));
			callSignal.throwIfAborted();
			const outcome = await ctx.executeTool(tool.name, args, { signal: callSignal });
			record.id = outcome.toolCall.id;
			record.name = tool.name;
			const fileChanges = fileChangesOf(outcome.result.details);
			if (fileChanges) record.fileChanges = fileChanges;
			if (outcome.isError) {
				record.status = callSignal.aborted ? "cancelled" : "error";
				record.error = truncateText(textOf(outcome.result) || `Tool "${tool.name}" failed`, ERROR_PREVIEW_CHARS);
			} else record.status = "ok";
			return toScriptValue(tool, outcome);
		} catch (error) {
			record.status = callSignal.aborted ? "cancelled" : "error";
			record.error ??= truncateText(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
			throw error;
		} finally {
			record.durationMs = performance.now() - start;
			publish();
		}
	};
	const sandboxTools: CodemodeTool[] = callable.map((tool) => ({
		name: tool.name,
		description: samples.get(tool.name),
		execute: (args, { signal }) => run(tool.name, args, signal, tool),
	}));

	// The wait for a worker counts toward the script's deadline.
	const deadline = sourceOptions.timeoutMs ?? Number.POSITIVE_INFINITY;
	const admission = await reserveCodemodeWorker(
		signal,
		Math.min(Math.max(0, deadline - (performance.now() - startedAt)), CODEMODE_WORKER_WAIT_MS),
	);
	if (admission !== "reserved") {
		const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: snapshot(),
			isError: true,
		};
	}
	// The reservation covers the one worker this script starts. A launch that resumes after the result
	// settled finds it released and starts no worker.
	let reserved = true;

	let sandbox: CodemodeSandbox | undefined;
	let result: CodemodeResult;
	try {
		sandbox = new CodemodeSandbox({
			tools: sandboxTools,
			globals: [
				...discovery.globals,
				...(options.models && ctx
					? createModelGlobals(ctx.modelRegistry, toolCallId, addCall, publish, addModelUsage, addGeneratedImages)
					: []),
			],
			timeoutMs: Math.max(1, Math.round(deadline - (performance.now() - startedAt))),
			wasm: loadQuickJSWasm(),
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			acquireWorker: () => {
				if (!reserved) throw new Error("The script already settled");
				// From here the sandbox releases the slot when the worker actually exits.
				reserved = false;
				return releaseCodemodeWorker;
			},
		});
		const store = ctx ? (options.readStore?.() ?? {}) : {};
		// The library's outer function uses tools and console as parameters.
		// A parameterless inner body lets scripts shadow either global as JavaScript allows.
		result = await sandbox.execute(`return await (async () => {${code}\n})();`, {
			signal,
			store,
			pendingNamespaces: discovery.names,
			executePending: (name, args, { signal }) => run(name, args, signal),
		});
	} finally {
		live = false;
		try {
			await sandbox?.close();
		} finally {
			if (reserved) {
				reserved = false;
				releaseCodemodeWorker();
			}
		}
	}
	// Calls still marked running were cut off by the script ending, a timeout, or an abort.
	for (const call of calls) {
		if (call.status === "running") call.status = "cancelled";
	}

	const scriptOutput = [...result.output];
	if (result.ok) {
		const { set, delete: deleted } = result.storeWrites;
		if (Object.keys(set).length > 0 || deleted.length > 0) {
			options.writeStore?.({ set, delete: deleted });
		}
		// pi extension: a returned value is appended like text().
		if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
	}
	const items = formatOutput(scriptOutput);
	if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, calls, callCount)}` });
	if (generatedImages > 0 && !items.some((item) => item.type === "image")) {
		items.push({
			type: "text",
			text: `Note: models.generateImages() returned ${generatedImages} image${generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
		});
	}

	const truncated = await truncateOutput(
		joinAdjacentText(items),
		sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
	);
	// After truncation, which joins the text items and moves images after them, so each path stays
	// next to its image and is never cut.
	const output = joinAdjacentText(await saveImages(truncated.items));
	const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
	const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
	const details = snapshot();
	if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
	return {
		content: [{ type: "text", text: header }, ...output],
		details,
		...(modelUsage ? { usage: modelUsage } : {}),
		...(result.ok ? {} : { isError: true }),
	};
}
