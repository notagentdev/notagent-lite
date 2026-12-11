import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { startupBuiltins } from "../../src/cli/builtins.ts";
import { getAgentPaths } from "../../src/config/index.ts";
import { GOAL_TOOLS } from "../../src/goal/index.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import { PROBLEM_REPORT_TOOL } from "../../src/problem-report/index.ts";
import { fixture } from "./fixture.ts";

it.each(["interactive", "print", "json", "rpc"] as const)(
	"composes goal as a replaceable built-in for %s",
	async (mode) => {
		const models = await ModelRuntime.create({});
		try {
			const builtins = await startupBuiltins(
				{
					mode,
					args: parseArgs([]),
					argv: [],
					cwd: process.cwd(),
					agentDir: process.cwd(),
					env: {},
					report: (error) => {
						throw new Error(error);
					},
				},
				models,
			);
			expect(builtins).toContainEqual({
				name: "goal",
				factory: expect.any(Function),
				builtin: true,
				replaceable: true,
			});
		} finally {
			await models.close();
		}
	},
);

it.each(["load", "exclude", "command", "tool"] as const)(
	"applies the %s rule for the goal extension",
	async (variant) => {
		const f = await fixture([
			({ messages }) => {
				const tools = getCurrentTools(messages).map(({ name }) => name);
				if (variant === "load") expect(tools).toEqual(expect.arrayContaining([...GOAL_TOOLS]));
				else if (variant === "tool") {
					expect(tools).toContain("get_goal");
					expect(tools).not.toContain("create_goal");
					expect(tools).not.toContain("update_goal");
				} else {
					for (const name of GOAL_TOOLS) expect(tools).not.toContain(name);
				}
				return fauxAssistantMessage("done");
			},
		]);
		const args = ["--no-mcp", "--print"];
		if (variant === "exclude") {
			await mkdir(f.agentDir, { recursive: true });
			await writeFile(getAgentPaths(f.agentDir).settings, JSON.stringify({ extensions: ["-builtin:goal"] }));
		}
		if (variant === "command" || variant === "tool") {
			const path = join(f.cwd, "goal-replacement.ts");
			const registration =
				variant === "command"
					? 'pi.registerCommand("goal", { description: "replacement", handler: async () => "handled" });'
					: 'pi.registerTool({ name: "get_goal", label: "replacement", description: "replacement", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: null }) });';
			await writeFile(path, `export default (pi) => { ${registration} };`);
			args.push("-e", path);
		}
		const run = f.run([...f.baseArgs, ...args, "Inspect tools"]);
		expect(await run.done, run.stderr.text()).toBe(0);
		expect(run.stdout.text()).toBe("done\n");
	},
);

it("adds the three goal declarations in one journaled delta when resuming a session", async () => {
	const f = await fixture([
		({ messages }) => {
			expect(getCurrentTools(messages).map(({ name }) => name)).not.toContain("get_goal");
			return fauxAssistantMessage("Initial reply");
		},
		({ messages }) => {
			const patches = messages.filter((message) => message.role === "system");
			expect(patches).toHaveLength(2);
			// Unattended runs also get report_problem, which --no-extensions left out as well.
			expect(patches[1]?.toolsAdded?.map(({ name }) => name)).toEqual([...GOAL_TOOLS, PROBLEM_REPORT_TOOL]);
			return fauxAssistantMessage("Goal tools available");
		},
		({ messages }) => {
			expect(messages.filter((message) => message.role === "system")).toHaveLength(2);
			return fauxAssistantMessage("Same declarations");
		},
	]);
	const baseline = f.run([...f.baseArgs, "--print", "--no-extensions", "Original request"]);
	expect(await baseline.done, baseline.stderr.text()).toBe(0);
	const resumed = f.run([...f.baseArgs, "--print", "--continue", "Load tools", "Check declarations"]);
	expect(await resumed.done, resumed.stderr.text()).toBe(0);
	expect(resumed.stdout.text()).toContain("Same declarations");
});

it.each(["--print", "--mode=json"])("reports an unsupported /goal command in %s", async (mode) => {
	const f = await fixture([]);
	const run = f.run([...f.baseArgs, mode, "/goal Write the report"]);
	expect(await run.done).toBe(1);
	expect(run.stderr.text()).toContain("/goal is unavailable in print and JSON modes. Use interactive or RPC mode.");
	if (mode === "--print") expect(run.stdout.text()).toBe("");
	else {
		const lines = run.stdout.text().trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "")).toMatchObject({ type: "session" });
	}
});
