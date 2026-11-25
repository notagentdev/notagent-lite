import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fixture, piped } from "../cli/fixture.ts";

function records(stdout: string) {
	expect(stdout).toMatch(/\n$/);
	return stdout
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

describe("JSON mode through main", () => {
	it("writes the header, startup entries, compact deltas, tools, and final events in protocol order", async () => {
		const { baseArgs, cwd, run } = await fixture([
			fauxAssistantMessage([fauxThinking("think"), fauxToolCall("ls", { path: "." }, { id: "tool-id" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxText("finished")),
		]);
		const result = run([...baseArgs, "--mode=json", "--no-session", "prompt"], {
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.appendEntry("startup", { status: "ready" });
						console.log("startup log");
					});
				},
			],
		});
		expect(await result.done).toBe(0);
		expect(result.stderr.text()).toBe("startup log\n");
		const output = records(result.stdout.text());
		expect(output[0]).toMatchObject({
			type: "session",
			id: expect.any(String),
			timestamp: expect.any(String),
			version: expect.any(Number),
			cwd,
		});
		expect(output[1]).toMatchObject({ type: "entry_appended", entry: { type: "custom", customType: "startup" } });
		expect(output.map(({ type }) => type)).toEqual(
			expect.arrayContaining([
				"agent_start",
				"turn_start",
				"message_start",
				"message_update",
				"message_end",
				"tool_execution_start",
				"tool_execution_end",
				"turn_end",
				"agent_end",
				"agent_settled",
			]),
		);
		const updates = output.filter(({ type }) => type === "message_update");
		expect(updates.length).toBeGreaterThan(2);
		for (const update of updates) {
			expect(Object.keys(update).sort()).toEqual(["assistantMessageEvent", "type", "usage"]);
			expect(update.usage).toMatchObject({ input: expect.any(Number), totalTokens: expect.any(Number) });
			expect(update.assistantMessageEvent).not.toHaveProperty("partial");
		}
		expect(updates.map(({ assistantMessageEvent }) => assistantMessageEvent)).toContainEqual({
			type: "toolcall_start",
			contentIndex: 1,
			id: "tool-id",
			toolName: "ls",
		});
		const end = output.findLast(({ type }) => type === "message_end");
		expect(end).toMatchObject({
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "finished" }] },
		});
		expect(output.at(-1)).toEqual({ type: "agent_settled", aborted: false });
	});

	it.each([
		{ reason: "stop", code: 0 },
		{ reason: "error", code: 1 },
		{ reason: "aborted", code: 1 },
		{ reason: "length", code: 1 },
	] as const)("returns $code for an assistant response ending in $reason", async ({ reason, code }) => {
		const { baseArgs, run } = await fixture([fauxAssistantMessage("reply", { stopReason: reason })]);
		const result = run([...baseArgs, "--mode=json", "--no-session", "prompt"]);
		expect(await result.done).toBe(code);
		expect(records(result.stdout.text())).toContainEqual(
			expect.objectContaining({
				type: "message_end",
				message: expect.objectContaining({ role: "assistant", stopReason: reason }),
			}),
		);
	});

	it.each([
		{ signal: "SIGINT", code: 130 },
		{ signal: "SIGTERM", code: 143 },
		{ signal: "SIGHUP", code: 129 },
	])("aborts on $signal and drains queued frames before returning $code", async ({ signal, code }) => {
		const entered = Promise.withResolvers<void>();
		const { baseArgs, run } = await fixture([
			async (...[, options]) => {
				entered.resolve();
				await delay(30_000, undefined, { signal: options?.signal });
				return fauxAssistantMessage("too late");
			},
		]);
		const result = run([...baseArgs, "--mode=json", "--no-session", "prompt"], {}, 5);
		await Promise.race([
			entered.promise,
			result.done.then((code) => {
				throw new Error(`Early exit ${code}: ${result.stderr.text()}`);
			}),
		]);
		result.signals.emit(signal);
		expect(await result.done).toBe(code);
		expect(records(result.stdout.text()).at(-1)).toEqual({ type: "agent_settled", aborted: true });
		expect(result.signals.listenerCount(signal)).toBe(0);
	});

	it("cancels an open stdin pipe on SIGINT before a model request", async () => {
		const { faux, baseArgs, run } = await fixture();
		const stdin = piped();
		const result = run([...baseArgs, "--mode=json", "--no-session", "prompt"], { stdin });
		result.signals.emit("SIGINT");
		expect(await result.done).toBe(130);
		expect(faux.state.callCount).toBe(0);
		expect(result.stdout.text()).toBe("");
		stdin.destroy();
	});
});
