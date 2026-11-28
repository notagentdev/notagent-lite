import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { createCodemodeExtension } from "../../src/codemode/index.ts";
import type { SessionRuntime } from "../../src/core/index.ts";
import { TASK_NOTIFICATION_TYPE, TASK_TOOL_NAMES } from "../../src/tools/index.ts";
import { deferred, fixture, required } from "./fixture.ts";

const gated = `
	const fs = require("node:fs");
	const timer = setInterval(() => {
		if (!fs.existsSync("release")) return;
		clearInterval(timer);
		console.log("task result");
	}, 10);
`;

const startTask = (command = gated) =>
	fauxAssistantMessage(fauxToolCall("bash", { command, description: "Build job", run_in_background: true }));

function taskNotices(runtime: SessionRuntime) {
	return runtime.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_NOTIFICATION_TYPE);
}

const logs = new Set<string>();
afterEach(async () => {
	await Promise.all([...logs].map((log) => rm(log, { force: true })));
	logs.clear();
});

function trackTaskLogs(runtime: SessionRuntime) {
	runtime.subscribe((event) => {
		if (event.type !== "tool_execution_end" || event.toolName !== "bash") return;
		const path: unknown = event.result?.details?.fullOutputPath;
		if (typeof path === "string") logs.add(path);
	});
}

it("starts a fresh idle turn for a completion, journals it once, and restores only the transcript", async () => {
	const { runtime, cwd, session } = await fixture(
		[startTask(), fauxAssistantMessage("I'll continue when it ends."), fauxAssistantMessage("Handled the result.")],
		{ mode: "rpc", persist: true, payload: true },
	);
	trackTaskLogs(runtime);
	const runIds: (number | undefined)[] = [];
	runtime.subscribe((event) => {
		if (event.type === "agent_start") runIds.push(runtime.runId);
	});
	await runtime.prompt("Start the task");
	expect(runtime.isIdle).toBe(true);
	expect(runtime.backgroundShells).toBe(1);
	expect(taskNotices(runtime)).toEqual([]);
	await writeFile(join(cwd, "release"), "");
	await vi.waitFor(() => expect(taskNotices(runtime)).toHaveLength(1));
	await runtime.waitForIdle();
	expect(new Set(runIds).size).toBe(2);
	expect(taskNotices(runtime)[0]).toMatchObject({
		display: true,
		content: expect.stringContaining("task result"),
		details: { kind: "shell", status: "completed" },
	});
	const original = required(session.getSessionFile());
	await runtime.newSession();
	expect(taskNotices(runtime)).toEqual([]);
	await runtime.switchSession(original);
	expect(taskNotices(runtime)).toHaveLength(1);
	expect(runtime.backgroundShells).toBe(0);
	expect(new Set(runIds).size).toBe(2);
});

it("queues completions as follow-ups in the active run and gives queued user steering priority", async () => {
	const entered = deferred();
	const reply = deferred();
	const { runtime, cwd, payloads } = await fixture(
		[
			startTask(),
			async () => {
				entered.resolve();
				await reply.promise;
				return fauxAssistantMessage("Continuing the current run.");
			},
			fauxAssistantMessage("Saw the user input."),
			fauxAssistantMessage("Saw the task completion."),
		],
		{ mode: "rpc", payload: true },
	);
	trackTaskLogs(runtime);
	const runIds: (number | undefined)[] = [];
	const noticeQueued = deferred();
	runtime.subscribe((event) => {
		if (event.type === "agent_start") runIds.push(runtime.runId);
		if (event.type === "queue_changed" && event.change.type === "enqueue" && event.change.kind === "followUp")
			noticeQueued.resolve();
	});
	const prompt = runtime.prompt("Start and continue working");
	try {
		await entered.promise;
		await runtime.steer("User steering");
		await writeFile(join(cwd, "release"), "");
		await noticeQueued.promise;
		expect(taskNotices(runtime)).toEqual([]);
		expect(runtime.getFollowUpMessages()).toEqual([]);
		reply.resolve();
		await prompt;
		await runtime.waitForIdle();
		expect(new Set(runIds).size).toBe(1);
		expect(taskNotices(runtime)).toHaveLength(1);
		expect(JSON.stringify(payloads[2])).toContain("User steering");
		expect(JSON.stringify(payloads[2])).not.toContain("<task-finished ");
		expect(JSON.stringify(payloads[3])).toContain("<task-finished ");
	} finally {
		reply.resolve();
	}
});

it("supports existing structured foreground results and a task ID from code mode", async () => {
	const code = `
		const foreground = await tools.bash({ command: "console.log('foreground')" });
		const background = await tools.bash({
			command: ${JSON.stringify(gated)}, description: "Script job", run_in_background: true
		});
		return { foreground, background };
	`;
	const { runtime, cwd, session } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("codemode", { code })),
			fauxAssistantMessage("The script returned."),
			fauxAssistantMessage("The background script finished."),
		],
		{ mode: "rpc", settings: { codemode: { mode: "only" } }, extensions: [createCodemodeExtension()] },
	);
	trackTaskLogs(runtime);
	runtime.setActiveTools([...runtime.getActiveToolNames(), "codemode"]);
	await runtime.prompt("Run both shell calls from code mode");
	const toolResult = session
		.getProjectionView()
		.messages.find((message) => message.role === "toolResult" && message.toolName === "codemode");
	const output = toolResult?.role === "toolResult" ? toolResult.content[1] : undefined;
	expect(output?.type).toBe("text");
	expect(JSON.parse(output?.type === "text" ? output.text : "")).toMatchObject({
		foreground: { output: "foreground\n", exit_code: 0 },
		background: { task_id: expect.any(String), status: "running", description: "Script job" },
	});
	expect(runtime.backgroundShells).toBe(1);
	await writeFile(join(cwd, "release"), "");
	await vi.waitFor(() => expect(taskNotices(runtime)).toHaveLength(1));
	await runtime.waitForIdle();
});

it.each(["print", "json"] as const)("offers only foreground execution in %s mode", async (mode) => {
	const { runtime } = await fixture([], { mode });
	const tools = runtime.getAllTools();
	expect(tools.map((tool) => tool.name)).not.toEqual(expect.arrayContaining([...TASK_TOOL_NAMES]));
	const shell = required(tools.find((tool) => tool.name === "bash"));
	expect(shell.description).toContain("Background execution is not available here.");
	expect(shell.parameters).not.toHaveProperty("properties.run_in_background");
});

it.skipIf(process.platform === "win32").each(["new", "switch", "exit"] as const)(
	"terminates the task process group on %s, even when it ignores SIGTERM",
	async (action) => {
		const script = `
			const fs = require("node:fs");
			process.on("SIGTERM", () => {});
			fs.writeFileSync("pid", String(process.pid));
			setInterval(() => {}, 1000);
		`;
		const responses = [
			...(action === "switch" ? [fauxAssistantMessage("Other session.")] : []),
			startTask(script),
			fauxAssistantMessage("Started."),
		];
		const { runtime, session, cwd } = await fixture(responses, {
			mode: "rpc",
			persist: true,
		});
		trackTaskLogs(runtime);
		let other: string | undefined;
		if (action === "switch") {
			await runtime.prompt("Seed the first session");
			other = required(session.getSessionFile());
			await runtime.newSession();
			await runtime.prompt("Start on the new session");
		} else {
			await runtime.prompt("Start test process");
		}
		const pid = await vi.waitFor(async () => Number(await readFile(join(cwd, "pid"), "utf8")));
		expect(runtime.backgroundShells).toBe(1);
		if (action === "new") await runtime.newSession();
		else if (action === "switch") await runtime.switchSession(required(other));
		else await runtime.dispose();
		expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
		expect(runtime.backgroundShells).toBe(0);
		expect(taskNotices(runtime)).toHaveLength(0);
	},
);

it("keeps queued completion notices when the user clears pending input and interrupts the active turn", async () => {
	const entered = deferred();
	const reply = deferred();
	const { runtime, cwd } = await fixture(
		[
			startTask(),
			async () => {
				entered.resolve();
				await reply.promise;
				return fauxAssistantMessage("Interrupted response.");
			},
			fauxAssistantMessage("Handled the completion."),
		],
		{ mode: "rpc" },
	);
	trackTaskLogs(runtime);
	const noticeQueued = deferred();
	runtime.subscribe((event) => {
		if (event.type === "queue_changed" && event.change.type === "enqueue" && event.change.kind === "followUp")
			noticeQueued.resolve();
	});
	const prompt = runtime.prompt("Start a task");
	try {
		await entered.promise;
		await runtime.steer("Remove this draft");
		await writeFile(join(cwd, "release"), "");
		await noticeQueued.promise;
		expect(runtime.clearQueue().steering).toEqual([{ text: "Remove this draft", images: [] }]);
		const interrupted = runtime.abort();
		reply.resolve();
		await Promise.all([prompt, interrupted]);
		await vi.waitFor(() => expect(taskNotices(runtime)).toHaveLength(1));
		await runtime.waitForIdle();
		expect(
			runtime.messages.some(
				(message) => message.role === "user" && JSON.stringify(message).includes("Remove this draft"),
			),
		).toBe(false);
	} finally {
		reply.resolve();
	}
});
