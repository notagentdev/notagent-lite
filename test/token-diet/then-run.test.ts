import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import type { InlineExtension } from "../../src/extensions/index.ts";
import { fixture, required, text } from "../core/fixture.ts";

const experimental = { thenRun: true };
const show = 'console.log("seen " + require("fs").readFileSync("data.txt", "utf8"))';

async function run(calls: ReturnType<typeof fauxToolCall>[], extensions: InlineExtension[] = []) {
	const { runtime, payloads, session, cwd } = await fixture(
		[fauxAssistantMessage(calls), fauxAssistantMessage("Done")],
		{
			payload: true,
			settings: { experimental },
			extensions,
		},
	);
	await writeFile(join(cwd, "data.txt"), "one");
	await runtime.prompt("Change it");
	const results = required(payloads.at(-1)).filter((message) => message.role === "toolResult");
	return { results, session, data: await readFile(join(cwd, "data.txt"), "utf8") };
}

const edit = (from: string, to: string, command?: string) =>
	fauxToolCall("edit", {
		path: "data.txt",
		edits: [{ oldText: from, newText: to }],
		...(command === undefined ? {} : { then_run: command }),
	});

it("runs the command after the change and returns both results with one call", async () => {
	const { results, session } = await run([edit("one", "two", show)]);
	expect(results).toHaveLength(1);
	expect(text(results[0])).toContain("Successfully replaced 1 block(s) in data.txt.\n\nthen_run:\nseen two");
	const entry = session.getEntries().find((e) => e.type === "message" && e.message.role === "toolResult");
	expect(entry).toMatchObject({
		message: {
			details: { diff: expect.stringContaining("two"), thenRun: { isError: false } },
			nestedCalls: { calls: [{ name: "bash", status: "ok" }] },
		},
	});
});

it("runs the changes of one reply in order, so the last command sees all of them", async () => {
	const write = fauxToolCall("write", { path: "data.txt", content: "a", then_run: show });
	const { results } = await run([write, edit("a", "b"), edit("b", "c", show)]);
	expect(results.map(text).join("\n")).toMatch(/seen a[\s\S]*seen c/);
});

it("keeps the change and reports a failing command", async () => {
	const { results, data } = await run([edit("one", "two", 'console.log("broken"); process.exitCode = 3')]);
	expect(data).toBe("two");
	expect(results[0]).toMatchObject({ isError: false });
	expect(text(results[0])).toMatch(/The change is in place, but then_run failed:\nbroken[\s\S]*code 3/);
});

it("does not run the command when the change fails", async () => {
	const { results, data } = await run([edit("missing", "two", 'require("fs").writeFileSync("data.txt", "ran")')]);
	expect(results[0]).toMatchObject({ isError: true });
	expect(data).toBe("one");
});

it("lets the policies of the shell tool block the command", async () => {
	const guard: InlineExtension = {
		name: "guard",
		factory: (api) => {
			api.on("tool_call", (event) => (event.toolName === "bash" ? { block: true, reason: "no shell" } : undefined));
		},
	};
	const { results, data } = await run([edit("one", "two", show)], [guard]);
	expect(data).toBe("two");
	expect(text(results[0])).toContain("The change is in place, but then_run failed:\nno shell");
});

it("offers then_run only with the experiment", async () => {
	for (const enabled of [true, false]) {
		const { runtime, payloads } = await fixture([fauxAssistantMessage("Done")], {
			payload: true,
			settings: { experimental: { thenRun: enabled } },
		});
		await runtime.prompt("Hi");
		expect(JSON.stringify(payloads[0]).includes("then_run")).toBe(enabled);
	}
});

it("is on without a saved choice, is not counted as an opt-in feature, and stays off when a resumed session ran without it", async () => {
	const settings = { experimental: { thenRun: undefined, packOutputs: undefined } };
	const { runtime, payloads, session } = await fixture([fauxAssistantMessage("Done")], { payload: true, settings });
	await runtime.prompt("Hi");
	expect(JSON.stringify(payloads[0])).toContain("then_run");
	expect(runtime.experimentalFeatureCount).toBe(0);
	expect(session.getEntries()[0]).toMatchObject({ data: { enabled: ["thenRun", "packOutputs"] } });

	const older = await fixture([fauxAssistantMessage("Done")], { payload: true, settings, startSource: "resume" });
	await older.runtime.prompt("Hi");
	expect(JSON.stringify(older.payloads[0])).not.toContain("then_run");
});
