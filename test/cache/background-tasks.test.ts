import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { TASK_NOTIFICATION_TYPE, TASK_TOOL_NAMES } from "../../src/tools/index.ts";
import { formatRow, promptTokens, totals } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

it("reads the complete cached prefix when a background task starts and its idle completion arrives", async () => {
	const command = `const fs = require("node:fs");
		const timer = setInterval(() => {
			if (!fs.existsSync("release")) return;
			clearInterval(timer);
			console.log("Build finished");
		}, 10);`;
	const { runtime, session, simulator } = await simulatedSession({
		mode: "rpc",
		files: {},
		folding: false,
		activeTools: ["bash", ...TASK_TOOL_NAMES],
		appendSystemPrompt: ["Stable cached prefix. ".repeat(500)],
		script: ({ index }) => {
			if (index === 0)
				return {
					toolCalls: [{ name: "bash", input: { command, description: "Build", run_in_background: true } }],
				};
			return { text: index === 1 ? "The task is running." : "The build finished." };
		},
	});
	let log: string | undefined;
	runtime.subscribe((event) => {
		if (event.type === "tool_execution_end" && event.toolName === "bash") log = event.result?.details?.fullOutputPath;
	});
	try {
		await runtime.prompt("Start the build");
		expect(simulator.requests).toHaveLength(2);
		await writeFile(join(session.getCwd(), "release"), "");
		await vi.waitFor(() => expect(simulator.requests).toHaveLength(3));
		await runtime.waitForIdle();
		expect(simulator.errors).toEqual([]);
		let previous: (typeof simulator.requests)[number] | undefined;
		for (const request of simulator.requests) {
			expect(request.usage.cache_read_input_tokens).toBe(previous ? promptTokens(previous) : 0);
			if (previous) {
				const content = ({ source, block: { cache_control, ...block } }: (typeof request.blocks)[number]) => ({
					source,
					block,
				});
				expect(request.blocks.slice(0, previous.blocks.length).map(content)).toEqual(previous.blocks.map(content));
			}
			previous = request;
		}
		expect(JSON.stringify(simulator.requests[2]?.body)).toContain("Build completed.");
		const entries = session.getBranch();
		expect(
			entries.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_NOTIFICATION_TYPE),
		).toHaveLength(1);
		expect(entries.filter((entry) => entry.type === "message" && entry.message.role === "system")).toHaveLength(1);
		console.log(formatRow("Background shell task and idle completion", totals(simulator.requests)));
	} finally {
		await runtime.dispose();
		if (log) await rm(log, { force: true });
	}
});
