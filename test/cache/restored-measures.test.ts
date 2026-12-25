import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import type { Settings } from "../../src/config/types.ts";
import { foldableSteps } from "../../src/fold/index.ts";
import type { SessionManager } from "../../src/session/index.ts";
import { turnOf } from "./agent.ts";
import type { BilledRequest, ScriptedReply, SimulatedRequest } from "./anthropic-simulator.ts";
import { taskBill } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

type Switch = keyof NonNullable<Settings["experimental"]>;
const records = Array.from({ length: 480 }, (_, i) => `module record ${i} passed its validation`).join("\n");
const call = (name: string, input: Record<string, unknown>) => ({ name, input });
const read = (path: string) => call("read", { path });
const done = { text: "Finished." };
interface Scenario {
	measure: Switch;
	title: string;
	files?: Record<string, string>;
	tools?: string[];
	script: (request: SimulatedRequest, session: SessionManager) => ScriptedReply;
	lengths: [number, number];
	folding?: boolean;
}
const scenarios: Scenario[] = [
	{
		measure: "shellPreview",
		title: "measures eight long foreground logs",
		lengths: [9, 9],
		script: ({ index }) =>
			index === 8
				? done
				: {
						toolCalls: [
							call("bash", {
								command: "for(let i=0;i<480;i++) console.log('module record '+i+' passed its validation')",
							}),
						],
					},
	},
	{
		measure: "repeatBreaker",
		title: "a model that retries a missing file until told to conclude",
		lengths: [19, 9],
		script: (req) =>
			req.index === 18 || turnOf(req).result?.text.includes("Write your final response now")
				? done
				: { toolCalls: [read("missing.txt")] },
	},
	{
		measure: "searchPreview",
		title: "wide grep and directory listings",
		tools: ["find", "ls", "grep", "read"],
		files: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`long-module-name-${i}.txt`, "diagnostic text"])),
		lengths: [4, 4],
		script: ({ index }) =>
			index === 0
				? { toolCalls: [call("ls", {})] }
				: index === 1
					? { toolCalls: [call("find", { pattern: "*.txt" })] }
					: index === 2
						? { toolCalls: [call("grep", { pattern: "diagnostic", glob: "*.txt" })] }
						: done,
	},
	{
		measure: "packOutputs",
		title: "four large reads, each followed by five small steps",
		folding: true,
		lengths: [25, 25],
		script: ({ index }) => (index === 24 ? done : { toolCalls: [read(index % 6 === 0 ? "data" : "small")] }),
	},
	{
		measure: "packOutputs",
		title: "one large result, needed in full again after it was packed",
		folding: true,
		lengths: [9, 10],
		script: ({ index, body }) => {
			const id = /\[Packed read result[^\]]*entry_id \\"([^"\\]+)/.exec(JSON.stringify(body))?.[1];
			if (index === 6 && id) return { toolCalls: [call("context_fold", { action: "read", entry_id: id })] };
			if (index === (id ? 9 : 8)) return done;
			return { toolCalls: [read(index === 0 ? "data" : "small")] };
		},
	},
	{
		measure: "thenRun",
		title: "ten changes, each checked by a command",
		lengths: [21, 11],
		script: ({ index, body }) => {
			const check = "console.log('ok '.repeat(300))";
			const write = (n: number, extra = {}) => ({
				toolCalls: [call("write", { path: `new-${n}`, content: `value ${n}`, ...extra })],
			});
			if (JSON.stringify(body.tools).includes("then_run"))
				return index === 10 ? done : write(index, { then_run: check });
			if (index === 20) return done;
			return index % 2 ? { toolCalls: [call("bash", { command: check })] } : write(index / 2);
		},
	},
	{
		measure: "pruneOutputs",
		title: "a partial explicit fold with older large results in its rewritten suffix",
		folding: true,
		lengths: [15, 15],
		script: (req, session) => {
			if (req.index === 10) {
				const end = foldableSteps(session.getBranch())[5];
				if (!end) throw Error("Missing finished steps");
				return {
					toolCalls: [call("context_fold", { action: "fold", to: end.id, summary: "Six modules passed validation." })],
				};
			}
			return req.index === 14 ? done : { toolCalls: [read("data")] };
		},
	},
];
for (const scenario of scenarios)
	it(scenario.title, async () => {
		const rows = [];
		const foldHits: number[][] = [];
		for (const enabled of [false, true]) {
			const paths = new Set<string>();
			let session: SessionManager;
			const sim = await simulatedSession({
				folding: scenario.folding ?? false,
				activeTools: scenario.tools,
				experimental: { [scenario.measure]: enabled },
				files: { data: records, small: "one line", a: "A", b: "B", c: "C", d: "D", ...scenario.files },
				script: (req) => {
					const result = turnOf(req).result;
					if (result?.isError && scenario.measure !== "repeatBreaker")
						throw Error(`Unexpected tool error: ${result.text}`);
					const path = result?.text.match(/Full (?:output|result): (.+)\]/)?.[1];
					if (path) paths.add(path);
					return scenario.script(req, session);
				},
			});
			session = sim.session;
			try {
				await sim.runtime.prompt("Inspect the modules and return the outcome.");
				expect(sim.simulator.errors).toEqual([]);
				const requests = sim.simulator.requests;
				expect(requests.length).toBe(scenario.lengths[enabled ? 1 : 0]);
				const result = taskBill(requests);
				rows.push(result);
				if (scenario.measure === "pruneOutputs") {
					const result = reqText(requests[11]);
					expect(result.includes("For exact output call")).toBe(enabled);
					expect(reqText(requests[10])).not.toContain("For exact output call");
					const previous = requiredRequest(requests, 11);
					expect(requiredRequest(requests, 12).usage.cache_read_input_tokens).toBe(previous.blocks.at(-1)?.cumulative);
					foldHits.push(requests.slice(0, 12).map((r) => r.readEnd));
				}
			} finally {
				for (const path of paths) await rm(path, { force: true });
			}
		}
		if (scenario.measure === "pruneOutputs") expect(foldHits[1]).toEqual(foldHits[0]);
		const [off, on] = rows;
		if (!off || !on) throw Error("Missing simulation pair");
		for (const metric of ["tokens", "cost"] as const) expect(on[metric]).toBeLessThan(off[metric]);
		console.log(scenario.measure, scenario.title, JSON.stringify(rows));
	});
function reqText(request: BilledRequest | undefined) {
	return JSON.stringify(request?.body) ?? "";
}

function requiredRequest(requests: BilledRequest[], index: number) {
	const request = requests[index];
	if (!request) throw Error("Missing request");
	return request;
}
