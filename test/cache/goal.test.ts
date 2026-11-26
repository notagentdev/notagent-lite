import { Type } from "typebox";
import { expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { startupBuiltins } from "../../src/cli/builtins.ts";
import type { SessionRuntime } from "../../src/core/index.ts";
import { createNoopUI } from "../../src/extensions/index.ts";
import { GOAL_TOOLS } from "../../src/goal/index.ts";
import { readGoal } from "../../src/goal/state.ts";
import { required } from "../core/fixture.ts";
import { formatRow, promptTokens, totals } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

it("reuses the entire previous Anthropic request through continuations, an edit and a budget limit", async () => {
	let runtime: SessionRuntime | undefined;
	const ui = createNoopUI();
	Object.assign(ui, { editor: async () => "Build the revised goal <&>" });
	const {
		runtime: sessionRuntime,
		session,
		simulator,
	} = await simulatedSession({
		mode: "rpc",
		ui,
		files: {},
		folding: false,
		activeTools: ["read"],
		appendSystemPrompt: ["Stable cached prefix. ".repeat(500)],
		loadInlineExtensions: (cwd, models) =>
			startupBuiltins(
				{
					mode: "rpc",
					args: parseArgs(["--no-mcp"]),
					argv: [],
					cwd,
					agentDir: cwd,
					env: {},
					report: (error) => {
						throw new Error(error);
					},
				},
				models,
			),
		extensions: [
			(pi) => {
				pi.registerTool({
					name: "fixture_edit",
					label: "Fixture edit",
					description: "Synchronize the objective edit during the run",
					parameters: Type.Object({}),
					async execute() {
						await required(runtime).prompt("/goal edit");
						return { content: [{ type: "text", text: "Objective edited" }], details: undefined };
					},
				});
			},
		],
		script: ({ index }) => {
			if (index === 0)
				return {
					toolCalls: [{ name: "create_goal", input: { objective: "Build the initial goal", token_budget: 6_000 } }],
				};
			if (index === 2) return { toolCalls: [{ name: "fixture_edit", input: {} }] };
			if (index === 5)
				return { text: "Worked on the goal. ".repeat(600), toolCalls: [{ name: "get_goal", input: {} }] };
			return { text: "Worked on the goal. ".repeat(100) };
		},
	});
	runtime = sessionRuntime;
	await runtime.prompt("Set the goal");
	await runtime.waitForIdle();
	expect(simulator.errors).toEqual([]);
	expect(readGoal(session.getBranch())?.goal).toMatchObject({
		status: "budget_limited",
		objective: "Build the revised goal <&>",
	});
	expect(simulator.requests).toHaveLength(7);
	let previous: (typeof simulator.requests)[number] | undefined;
	for (const request of simulator.requests) {
		expect(request.usage.cache_read_input_tokens).toBe(previous ? promptTokens(previous) : 0);
		if (previous) {
			const content = ({ source, block: { cache_control, ...block } }: (typeof request.blocks)[number]) => ({
				source,
				block,
			});
			expect(request.blocks.slice(0, previous.blocks.length).map(content)).toEqual(previous.blocks.map(content));
		}
		previous = request;
	}
	const body = simulator.requests.map(({ body }) => JSON.stringify(body));
	expect(body[3]).toContain("The active thread goal objective was edited by the user.");
	expect(body[6]).toContain("The active thread goal has reached its token budget.");
	const declarations = session.getProjectionView().messages.filter((message) => message.role === "system");
	expect(declarations).toHaveLength(1);
	expect(declarations[0]?.toolsAdded?.map(({ name }) => name)).toEqual(expect.arrayContaining([...GOAL_TOOLS]));
	console.log(formatRow("Goal continuations, objective edit, budget limit", totals(simulator.requests)));
});
