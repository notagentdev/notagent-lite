import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { TASK_NOTIFICATION_TYPE } from "../../../src/tools/index.ts";
import { rpcFixture } from "./fixture.ts";

it("streams an idle completion as an ordinary journaled RPC message", async () => {
	const command = `
		const fs = require("node:fs");
		const timer = setInterval(() => {
			if (!fs.existsSync("release")) return;
			clearInterval(timer);
			console.log("Build log line");
		}, 10);
	`;
	const { cwd, runtime, request, waitFor, done, input } = await rpcFixture([
		fauxAssistantMessage(fauxToolCall("bash", { command, description: "RPC build", run_in_background: true })),
		fauxAssistantMessage("Started."),
		fauxAssistantMessage("It completed."),
	]);
	let log: string | undefined;
	runtime.subscribe((event) => {
		if (event.type === "tool_execution_end" && event.toolName === "bash") log = event.result?.details?.fullOutputPath;
	});
	try {
		expect(await request({ type: "prompt", message: "Start the build" })).toMatchObject({ success: true });
		await vi.waitFor(() => expect(runtime.isIdle && runtime.backgroundShells === 1).toBe(true));
		await writeFile(join(cwd, "release"), "");
		const notice = await waitFor(
			(event) =>
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === TASK_NOTIFICATION_TYPE,
		);
		expect(notice).toMatchObject({ message: { details: { status: "completed" } } });
		expect(await request({ type: "get_messages" })).toMatchObject({
			success: true,
			data: { messages: expect.arrayContaining([expect.objectContaining({ customType: TASK_NOTIFICATION_TYPE })]) },
		});
	} finally {
		input.end();
		await done;
		if (log) await rm(log, { force: true });
	}
});
