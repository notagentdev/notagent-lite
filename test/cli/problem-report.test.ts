import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { startupBuiltins } from "../../src/cli/builtins.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import { PROBLEM_REPORT_ENTRY, PROBLEM_REPORT_TOOL } from "../../src/problem-report/index.ts";
import { fixture } from "./fixture.ts";

it("lets an unattended run report a problem to stderr and the journal and continue", async () => {
	let declared: string[] = [];
	let answer = "";
	const f = await fixture([
		({ messages }) => {
			declared = getCurrentTools(messages).map(({ name }) => name);
			return fauxAssistantMessage(
				fauxToolCall(PROBLEM_REPORT_TOOL, {
					summary: "The API key in .env is rejected",
					details: "curl returned 401 for every request.",
				}),
			);
		},
		({ messages }) => {
			const result = messages.findLast((message) => message.role === "toolResult");
			answer = result?.role === "toolResult" && result.content[0]?.type === "text" ? result.content[0].text : "";
			return fauxAssistantMessage("Continued without the API");
		},
	]);
	const run = f.run([...f.baseArgs, "--offline", "--session-dir", f.cwd, "--no-mcp", "--print", "Check the API"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(declared).toContain(PROBLEM_REPORT_TOOL);
	expect(answer).toContain("Continue the task");
	expect(run.stderr.text()).toContain(
		"Problem report: The API key in .env is rejected\ncurl returned 401 for every request.",
	);
	expect(run.stdout.text()).toContain("Continued without the API");
	const [file] = (await readdir(f.cwd)).filter((name) => name.endsWith(".jsonl"));
	const entries = (await readFile(join(f.cwd, file ?? ""), "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(entries.filter((entry) => entry.customType === PROBLEM_REPORT_ENTRY).map((entry) => entry.data)).toEqual([
		{ summary: "The API key in .env is rejected", details: "curl returned 401 for every request." },
	]);
});

it("loads the problem report built-in only in unattended modes", async () => {
	const { cwd } = await fixture();
	const models = await ModelRuntime.create({ providerFactories: {} });
	for (const mode of ["print", "json", "rpc", "interactive"] as const) {
		const builtins = await startupBuiltins(
			{ mode, argv: [], args: parseArgs(["--no-mcp"]), agentDir: cwd, cwd, env: {}, report: () => {} },
			models,
		);
		expect(builtins.some(({ name }) => name === "problem-report")).toBe(mode !== "interactive");
	}
});
