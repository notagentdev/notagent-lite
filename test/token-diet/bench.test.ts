import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { check, node } from "../../bench/token-diet/check.ts";
import { materialize, tasks } from "../../bench/token-diet/fixtures.ts";
import { addUsage, emptyUsage } from "../../bench/token-diet/usage.ts";

it.each(Object.entries(tasks))("rejects the initial %s fixture", async (name, task) => {
	const dir = await mkdtemp(join(tmpdir(), "td1-check-"));
	try {
		const cwd = join(dir, "repo");
		await materialize(task, cwd);
		expect(await check(task, cwd, dir, process.env)).toBe(false);
		if (name === "lookup") {
			await writeFile(join(cwd, "ANSWER.txt"), "amber-invoice-7\n");
			expect(await check(task, cwd, dir, process.env)).toBe(true);
		}
		if (name === "boundary") {
			await writeFile(join(cwd, "src/index.ts"), "export function conflicts(a,b){return a[0]<b[1] && b[0]<a[1];}");
			expect(await check(task, cwd, dir, process.env)).toBe(true);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("counts reasoning once and weights cached and uncached input independently", () => {
	const total = emptyUsage();
	addUsage(total, {
		input: 10,
		output: 20,
		reasoning: 8,
		cacheRead: 30,
		cacheWrite: 40,
		totalTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	expect(total).toMatchObject({ requests: 1, tokens: 100, cost: 63, reasoning: 8 });
});

it("passes an exact feature list to the bench CLI with the default provider", async () => {
	const dir = await mkdtemp(join(tmpdir(), "td3-bench-"));
	try {
		const cli = join(dir, "capture.mjs");
		const argsFile = join(dir, "args.json");
		const output = join(dir, "result.jsonl");
		await writeFile(
			cli,
			'import { writeFileSync } from "node:fs"; writeFileSync(process.env.BENCH_CAPTURE, JSON.stringify(process.argv.slice(2)));',
		);
		const features = "compactPrompt,shellPreview";
		const code = await node(
			[
				fileURLToPath(new URL("../../bench/token-diet/run.ts", import.meta.url)),
				"probe",
				cli,
				"boundary",
				"1",
				output,
				"--experimental",
				features,
			],
			dir,
			{ ...process.env, BENCH_CAPTURE: argsFile },
			20000,
		);
		expect(code).toBe(1); // The capture process produces no usage journal.
		const args: string[] = JSON.parse(await readFile(argsFile, "utf8"));
		expect(args.slice(args.indexOf("--model"))).toEqual(["--model", "gpt-6.2-sol", "--experimental", features]);
		expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({ experimental: features, measured: false });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
