import { expect, it } from "vitest";
import { foldableSteps } from "../../src/fold/index.ts";
import type { SessionManager } from "../../src/session/index.ts";
import { turnOf } from "./agent.ts";
import { prefixBlocks, type ScriptedReply, type SimulatedRequest } from "./anthropic-simulator.ts";
import { taskBill } from "./metrics.ts";
import { type SimulatedSessionOptions, simulatedSession } from "./session.ts";

async function compareRetainedFeatures(
	options: Omit<SimulatedSessionOptions, "script" | "experimental"> & {
		script: (req: SimulatedRequest, session: SessionManager) => ScriptedReply;
	},
	prompt: string,
	requests: number,
) {
	const run = async (experimental?: SimulatedSessionOptions["experimental"]) => {
		const sim = await simulatedSession({ ...options, experimental, script: (req) => options.script(req, sim.session) });
		await sim.runtime.prompt(prompt);
		expect(sim.simulator.errors).toEqual([]);
		expect(sim.simulator.requests).toHaveLength(requests);
		return taskBill(sim.simulator.requests);
	};
	const off = await run();
	const on = await run({ compactPrompt: true, leanMutations: true, unchangedReads: true });
	expect(on.tokens).toBeLessThanOrEqual(off.tokens);
	expect(on.cost).toBeLessThanOrEqual(off.cost);
}

const call = (name: string, input: Record<string, unknown>) => ({ toolCalls: [{ name, input }] });
const diagnostic = "checkpoint ERROR E714";
it.each([
	["bash", 2],
	["bash", 15],
	["grep", 2],
] as const)("keeps a middle diagnostic visible in %s through %i subsequent requests", async (tool, after) => {
	const log = Array.from({ length: tool === "grep" ? 80 : 120 }, (_, i) =>
		i === 54 ? diagnostic : `checkpoint ${i} ok`,
	).join("\n");
	await compareRetainedFeatures(
		{
			files: { "build.log": log, check: "verified" },
			activeTools: ["bash", "grep", "read"],
			folding: false,
			script: (req) => {
				if (req.index === 0)
					return tool === "bash"
						? call("bash", { command: "process.stdout.write(require('node:fs').readFileSync('build.log'))" })
						: call("grep", { pattern: "checkpoint", path: "build.log" });
				const evidence = prefixBlocks(req.body).find(
					({ block }) => block.type === "tool_result" && String(block.content).includes(diagnostic),
				);
				expect(evidence).toBeDefined();
				if (req.index > 1) expect(turnOf(req).result?.text).toBe("verified");
				return req.index === after ? { text: diagnostic } : call("read", { path: "check" });
			},
		},
		"Find the checkpoint error and verify the remaining checks.",
		1 + after,
	);
});
it("delivers each changing poll result until the task is ready", async () => {
	await compareRetainedFeatures(
		{
			files: { progress: "0" },
			folding: false,
			script: (req) => {
				if (req.index > 0) expect(turnOf(req).result?.text.trim()).toBe(String(req.index));
				return req.index === 13
					? { text: "Reached 13." }
					: call("bash", {
							command:
								"const f=require('node:fs');const n=1+Number(f.readFileSync('progress','utf8'));f.writeFileSync('progress',String(n));console.log(n)",
						});
			},
		},
		"Poll progress until it reaches 13.",
		14,
	);
});
it("preserves the exact text of an older result outside a partial fold", async () => {
	const evidence = Array.from({ length: 260 }, (_, i) => `module ${i} passed validation for checkpoint ${i * 31}`).join(
		"\n",
	);
	await compareRetainedFeatures(
		{
			files: { evidence, earlier: "Earlier work. ".repeat(900), small: "verified" },
			folding: true,
			script: (req, session) => {
				if (req.index < 10)
					return call("read", { path: req.index === 6 ? "evidence" : req.index < 6 ? "earlier" : "small" });
				if (req.index === 10) {
					const end = foldableSteps(session.getBranch())[5];
					if (!end) throw Error("Missing foldable steps");
					return call("context_fold", { action: "fold", to: end.id, summary: "Six checks finished." });
				}
				expect(turnOf(req).result?.text).toContain("Folded 6 step(s)");
				expect(
					prefixBlocks(req.body).some(({ block }) => block.type === "tool_result" && block.content === evidence),
				).toBe(true);
				return { text: "Verified the exact checkpoint list." };
			},
		},
		"Verify the exact checkpoint list after summarizing the earlier steps.",
		12,
	);
});
