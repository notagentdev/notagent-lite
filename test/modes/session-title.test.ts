import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { runJsonMode, runPrintMode } from "../../src/modes/index.ts";
import { fixture } from "../core/fixture.ts";
import { rpcFixture } from "./rpc/fixture.ts";

it.each([
	["print", runPrintMode],
	["JSON", runJsonMode],
] as const)("sends no title request in %s mode with automatic naming enabled", async (mode, run) => {
	const { runtime, faux } = await fixture([fauxAssistantMessage("Conversation answer")]);
	const output = { write: async () => undefined, drain: async () => undefined };
	expect(await run(runtime, { initialMessage: "Start working", messages: [], output, reportError: expect.fail })).toBe(
		0,
	);
	expect(faux.state.callCount, mode).toBe(1);
	expect(runtime.sessionName).toBeUndefined();
});

it("sends no title request in RPC mode with automatic naming enabled", async () => {
	const { runtime, faux, request, waitFor } = await rpcFixture([fauxAssistantMessage("Conversation answer")]);
	expect(await request({ type: "prompt", message: "Start working" })).toMatchObject({ success: true });
	await waitFor(({ type }) => type === "agent_settled");
	expect(faux.state.callCount).toBe(1);
	expect(runtime.sessionName).toBeUndefined();
});
