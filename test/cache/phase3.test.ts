import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { Settings } from "../../src/config/types.ts";
import { turnOf } from "./agent.ts";
import { prefixBlocks, type Script, type SimulatedRequest } from "./anthropic-simulator.ts";
import { taskBill } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

const architecture = await readFile(new URL("../../docs/ARCHITECTURE.md", import.meta.url), "utf8");

type Switch = keyof NonNullable<Settings["experimental"]>;
const records = Array.from({ length: 480 }, (_, i) => `module record ${i} passed its validation`).join("\n");
const call = (name: string, input: Record<string, unknown>) => ({ name, input });
const read = (path: string) => call("read", { path });
const files = { data: records, small: "x", a: "12", b: "23", c: "34", d: "45" };

interface Scenario {
	measure: Switch;
	title: string;
	prompt: string;
	lengths: [number, number];
	script: Script;
	folding?: boolean;
	tools?: string[];
	projectInstructions?: string;
	equal?: boolean;
}

function readFour(req: SimulatedRequest, heedGuidance: boolean) {
	const names = ["a", "b", "c", "d"];
	const batch = heedGuidance && JSON.stringify(req.body.system).includes("Batch independent calls");
	if (req.index < (batch ? 1 : 4))
		return { toolCalls: (batch ? names : names.slice(req.index, req.index + 1)).map(read) };
	const values = prefixBlocks(req.body)
		.filter(({ block }) => block.type === "tool_result")
		.map(({ block }) => Number(block.content));
	expect(values).toEqual([12, 23, 34, 45]);
	return { text: `Total: ${values.reduce((a, b) => a + b, 0)}.` };
}

const scenarios: Scenario[] = [
	{
		measure: "compactPrompt",
		title: "keeps cache eligibility when the read-only frame is near the minimum",
		projectInstructions: Array.from(
			{ length: 47 },
			(_, i) => `Module ${i}: run its validation and preserve public exports.`,
		).join("\n"),
		prompt: "Verify the file after each checkpoint.",
		tools: ["read"],
		lengths: [7, 7],
		equal: true,
		script: (req) => {
			if (req.index > 0) expect(turnOf(req).result?.text).toBe("x");
			return req.index === 6 ? { text: "Done." } : { toolCalls: [read("small")] };
		},
	},
	{
		measure: "compactPrompt",
		title: "batches four independent reads when the model follows the prompt",
		projectInstructions: architecture,
		prompt: "Add the values in a, b, c and d.",
		lengths: [5, 2],
		script: (req) => readFour(req, true),
	},
	{
		measure: "compactPrompt",
		title: "keeps a read-only prompt affordable when the model reads sequentially",
		projectInstructions: architecture,
		tools: ["read"],
		prompt: "Add the values in a, b, c and d.",
		lengths: [5, 5],
		script: (req) => readFour(req, false),
	},
	{
		measure: "compactPrompt",
		title: "answers a recovery question from the complete fold declaration",
		projectInstructions: architecture,
		prompt: "How can I inspect exact text from a fold while preserving the cache?",
		folding: true,
		lengths: [1, 1],
		script: (req) => {
			const fold = prefixBlocks(req.body).find(
				({ source, block }) => source === "tool" && block.name === "context_fold",
			);
			const description = String(fold?.block.description);
			const recovery = description.split("\n").find((line) => line.includes("restore_to_file:"));
			expect(recovery).toMatch(/fold_id/);
			expect(recovery).toMatch(/read.*grep/);
			expect(recovery).toMatch(/cache/);
			return { text: "Use context_fold with restore_to_file and the fold_id. Read or grep the saved transcript." };
		},
	},
	{
		measure: "leanMutations",
		title: "confirms four writes and four replacements",
		prompt: "Create and update each of four modules.",
		lengths: [9, 9],
		script: (req) => {
			const path = `module-${Math.floor(req.index / 2)}`;
			if (req.index > 0) expect(turnOf(req).result?.isError).toBe(false);
			if (req.index === 8) return { text: "Updated all four modules." };
			return {
				toolCalls: [
					req.index % 2 === 0
						? call("write", { path, content: records })
						: call("edit", { path, edits: [{ oldText: records, newText: "Validation complete." }] }),
				],
			};
		},
	},
	...[false, true].map(
		(large): Scenario => ({
			measure: "leanMutations",
			title: large
				? "retains all confirmation facts when shortening large mutations"
				: "retains small confirmations at their original cost",
			prompt: "Report which path was written, how many blocks changed, and why reapplying the edit fails.",
			lengths: [4, 4],
			equal: !large,
			script: (req: SimulatedRequest) => {
				const first = large ? records : "one";
				const edit = call("edit", {
					path: "module",
					edits: [
						{ oldText: first, newText: "1" },
						{ oldText: "two", newText: "2" },
					],
				});
				const result = turnOf(req).result;
				switch (req.index) {
					case 0:
						return { toolCalls: [call("write", { path: "module", content: `${first}\nunchanged\ntwo` })] };
					case 1:
						expect(result?.text).toMatch(/wrote (to )?module$/i);
						return { toolCalls: [edit] };
					case 2:
						expect(result?.text).toMatch(/2 block.* in module\.?$/);
						return { toolCalls: [edit] };
					default:
						expect(result?.isError).toBe(true);
						expect(result?.text).toContain("must match exactly");
						return { text: `Wrote module and replaced two blocks. Reapplying failed: ${result?.text}` };
				}
			},
		}),
	),
	{
		measure: "unchangedReads",
		title: "uses the original visible text to verify the last record on four reads",
		prompt: "Verify the last record in data on four consecutive reads.",
		lengths: [5, 5],
		script: (req) => {
			if (req.index > 0) {
				const result = turnOf(req).result?.text ?? "";
				if (result !== records) {
					expect(result).toBe('Unchanged file range. See earlier read {"path":"data","offset":1} for the full result.');
					const blocks = prefixBlocks(req.body).map(({ block }) => block);
					const read = blocks.find(
						(block) =>
							block.type === "tool_use" && block.name === "read" && JSON.stringify(block.input) === '{"path":"data"}',
					);
					expect(read).toBeDefined();
					expect(blocks.find((block) => block.type === "tool_result" && block.tool_use_id === read?.id)?.content).toBe(
						records,
					);
				}
			}
			return req.index === 4 ? { text: records.split("\n").at(-1) } : { toolCalls: [read("data")] };
		},
	},
	{
		measure: "unchangedReads",
		title: "returns the exact one-character file on every read",
		prompt: "Read small twice and report its exact contents.",
		lengths: [3, 3],
		equal: true,
		script: (req) => {
			if (req.index > 0) expect(turnOf(req).result?.text).toBe("x");
			return req.index === 2 ? { text: turnOf(req).result?.text } : { toolCalls: [read("small")] };
		},
	},
];

for (const scenario of scenarios) {
	it(scenario.title, async () => {
		const rows = [];
		for (const enabled of [false, true]) {
			const { runtime, simulator } = await simulatedSession({
				folding: scenario.folding ?? false,
				activeTools: scenario.tools,
				experimental: { [scenario.measure]: enabled },
				files,
				appendSystemPrompt: scenario.projectInstructions ? [scenario.projectInstructions] : [],
				script: scenario.script,
			});
			await runtime.prompt(scenario.prompt);
			expect(simulator.errors).toEqual([]);
			const bill = taskBill(simulator.requests);
			expect(bill.requests).toBe(scenario.lengths[enabled ? 1 : 0]);
			rows.push(bill);
		}
		const [off, on] = rows;
		if (!off || !on) throw Error("Missing simulation pair");
		console.log(scenario.measure, scenario.title, JSON.stringify(rows));
		for (const metric of ["tokens", "cost"] as const) {
			if (scenario.equal) expect(on[metric]).toBe(off[metric]);
			else expect(on[metric]).toBeLessThan(off[metric]);
		}
	});
}
