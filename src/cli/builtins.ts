import { Minimatch } from "minimatch";
import type { InlineExtension } from "../extensions/index.ts";
import type { ModelRuntime } from "../models/index.ts";
import type { Args } from "./args.ts";
import type { StartupOptions } from "./startup.ts";

const resourceTools = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const isMcpTool = (name: string) => name.startsWith("mcp__") || resourceTools.has(name);

function matcher(pattern: string) {
	return new Minimatch(pattern, { nonegate: true, nocomment: true });
}

export function toolExclusions(args: Args) {
	const patterns = args.excludeTools?.map(matcher) ?? [];
	const excludesMcp = patterns.some(({ pattern }) => pattern === "mcp__*");
	return (name: string) => (excludesMcp && resourceTools.has(name)) || patterns.some((pattern) => pattern.match(name));
}

export function toolSelection(args: Args) {
	const tools = args.tools ?? [];
	const modifiers = tools.some((name) => /^[+-]/.test(name));
	if (modifiers && !tools.every((name) => /^[+-]/.test(name))) {
		throw new Error("--tools cannot mix plain names with +name or -name modifiers.");
	}
	const patterns = new Map(modifiers ? [] : tools.map((name) => [name, matcher(name)]));
	return {
		tools,
		modifiers,
		isMcpTool,
		matches: (pattern: string, name: string) => patterns.get(pattern)?.match(name) ?? false,
	};
}

function mcpToolSelection(args: Args) {
	const { tools, modifiers, matches } = toolSelection(args);
	const excluded = toolExclusions(args);
	const plain = args.tools !== undefined && !modifiers;
	const filtersMcp = plain && tools.some(isMcpTool);
	const removed = new Set(modifiers ? tools.filter((name) => name.startsWith("-")).map((name) => name.slice(1)) : []);
	const added = new Set(modifiers ? tools.filter((name) => name.startsWith("+")).map((name) => name.slice(1)) : []);
	const listed = (name: string) => tools.some((pattern) => matches(pattern, name));
	const activateTool = (name: string) =>
		!excluded(name) && (plain ? listed(name) : added.has(name) || (!removed.has(name) && !args.noTools));
	const allowTool = (name: string) => {
		if (!isMcpTool(name)) return activateTool(name);
		if (excluded(name) || removed.has(name)) return false;
		if (plain) return (!args.noTools && !filtersMcp) || listed(name);
		return !args.noTools || added.has(name);
	};
	return { allowTool, activateTool };
}

export async function startupBuiltins(startup: StartupOptions, models: ModelRuntime): Promise<InlineExtension[]> {
	const unattended = startup.mode !== "interactive";
	const [
		{ createCodemodeExtension, createToolSearchExtension },
		{ createMcpExtension },
		{ createGoalExtension },
		ui,
		problemReport,
	] = await Promise.all([
		import("../codemode/index.ts"),
		import("../mcp/index.ts"),
		import("../goal/index.ts"),
		unattended ? undefined : import("../ui/index.ts"),
		unattended ? import("../problem-report/index.ts") : undefined,
	]);
	const { args, agentDir, report } = startup;
	return [
		{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
		{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
		{
			name: "mcp",
			factory: createMcpExtension({
				agentDir,
				disabled: args.noMcp ?? false,
				managerView: ui?.showMcpMenu,
				login: ui?.showMcpLogin,
				toolRenderer: ui?.mcpToolRenderer,
				credentialEnvironment: (signal) => models.credentialEnvironment(signal),
				report,
				...mcpToolSelection(args),
			}),
			replaceable: true,
			builtin: true,
		},
		{
			name: "goal",
			factory: createGoalExtension({
				agentDir,
				select: ui?.showGoalSelect,
				editor: ui?.showGoalEditor,
				toolRenderer: ui?.goalToolRenderer,
				messageRenderer: ui?.goalMessageRenderer,
			}),
			replaceable: true,
			builtin: true,
		},
		// Unattended runs get a way to report problems with the task or environment to the operator.
		...(problemReport
			? [
					{
						name: "problem-report",
						factory: problemReport.createProblemReportExtension({ report }),
						replaceable: true,
						builtin: true,
					},
				]
			: []),
	];
}
