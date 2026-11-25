import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import codemode from "../../src/codemode/index.ts";
import { fixture, required } from "../core/fixture.ts";

function call(code: string) {
	return fauxAssistantMessage(fauxToolCall("codemode", { code }));
}

it.each([
	{ tool: "sequential", session: "parallel", concurrency: 1 },
	{ tool: "parallel", session: "sequential", concurrency: 1 },
	{ tool: "parallel", session: "parallel", concurrency: 3 },
] as const)("runs nested calls with tool=$tool and session=$session", async ({ tool, session, concurrency }) => {
	let active = 0;
	let peak = 0;
	let finished = 0;
	const { runtime } = await fixture(
		[call("await Promise.all([tools.work({}), tools.work({}), tools.work({})])"), fauxAssistantMessage("done")],
		{
			activeTools: ["codemode", "work"],
			toolExecution: session,
			extensions: [
				codemode,
				(pi) =>
					pi.registerTool({
						name: "work",
						label: "Work",
						description: "Does work",
						parameters: Type.Object({}),
						executionMode: tool,
						async execute() {
							peak = Math.max(peak, ++active);
							await delay(30);
							active--;
							finished++;
							return { content: [], details: {} };
						},
					}),
			],
		},
	);
	await runtime.prompt("work");
	expect(finished).toBe(3);
	expect(peak).toBe(concurrency);
});

it("runs grandchildren inside the sequential parent's queue slot and journals their shared record", async () => {
	const { runtime } = await fixture(
		[call('// @options: {"timeout_ms": 2000}\nreturn await tools.outer({})'), fauxAssistantMessage("done")],
		{
			activeTools: ["codemode", "outer", "write"],
			toolExecution: "sequential",
			extensions: [
				codemode,
				(pi) =>
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Calls write",
						parameters: Type.Object({}),
						executionMode: "sequential",
						async execute(id, params, signal, update, ctx) {
							return (await ctx.executeTool("write", { path: "a.txt", content: "x" })).result;
						},
					}),
			],
		},
	);
	await runtime.prompt("write");
	const result = required(runtime.messages.find((message) => message.role === "toolResult"));
	expect(result.isError).toBe(false);
	expect(result.nestedCalls).toMatchObject({
		complete: true,
		calls: [
			{ name: "outer", id: `${result.toolCallId}/1`, status: "ok" },
			{ name: "write", id: `${result.toolCallId}/1/1`, status: "ok", arguments: { path: "a.txt", content: "x" } },
		],
	});
});

it("bounds journaled nested arguments and keeps only the last 256 display calls", async () => {
	const { runtime } = await fixture(
		[
			call(`
				await tools.echo({ value: 'é'.repeat(4096), index: 0 });
				for (let index = 1; index <= 4; index++) await tools.echo({ value: 'é'.repeat(4080), index });
				for (let index = 5; index <= 256; index++) await tools.echo({ value: 'ok', index });
			`),
			fauxAssistantMessage("done"),
		],
		{
			activeTools: ["codemode", "echo"],
			extensions: [
				codemode,
				(pi) =>
					pi.registerTool({
						name: "echo",
						label: "Echo",
						description: "Takes an argument",
						parameters: Type.Object({ value: Type.String(), index: Type.Number() }),
						async execute() {
							return { content: [], details: {} };
						},
					}),
			],
		},
	);
	await runtime.prompt("record");
	const result = required(runtime.messages.find((message) => message.role === "toolResult"));
	expect(result.isError).toBe(false);

	expect.soft(result.details).toMatchObject({ callCount: 257 });
	const details = result.details;
	if (typeof details !== "object" || !details || !("calls" in details) || !Array.isArray(details.calls)) {
		throw new Error("Missing display calls");
	}
	expect.soft(details.calls).toHaveLength(256);
	expect.soft(details.calls[0]).toMatchObject({ id: `${result.toolCallId}/2` });
	expect.soft(details.calls[255]).toMatchObject({ id: `${result.toolCallId}/257` });
	const journal = required(result.nestedCalls);
	expect(journal.complete).toBe(false);
	expect(journal.calls).toHaveLength(256);
	expect(journal.calls[0]?.arguments).toBeUndefined();
	expect(journal.calls[0]?.argumentsBytes).toBeGreaterThan(8192);
	expect(journal.calls[1]?.arguments?.index).toBe(1);
	expect(journal.calls[4]?.arguments?.index).toBe(4);
	expect(journal.calls[5]?.arguments?.index).toBe(5);
	expect(journal.calls[8]?.arguments).toBeUndefined();
	expect(journal.calls[8]?.argumentsBytes).toBeLessThan(8192);
	expect(journal.calls[255]?.id).toBe(`${result.toolCallId}/256`);
});
