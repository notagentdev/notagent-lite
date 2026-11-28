import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ShellRunner, spawnOwned } from "../../src/process/index.ts";
import {
	createBashToolDefinition,
	createCodingToolDefinitions,
	createTaskToolDefinitions,
	ShellTaskManager,
	taskNotification,
} from "../../src/tools/index.ts";
import { fixture, required } from "../core/fixture.ts";

let directory: string;
let manager: ShellTaskManager;
let notices: ReturnType<typeof taskNotification>[];
const logs = new Set<string>();
const shell: ShellRunner = {
	dialect: "bash",
	run: (script, options) => spawnOwned(process.execPath, ["-e", script], options),
};
const gated = `
	const fs = require("node:fs");
	console.log("starting");
	const timer = setInterval(() => {
		if (!fs.existsSync("release")) return;
		clearInterval(timer);
		console.error("finished");
	}, 10);
`;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "nal-tasks-"));
	notices = [];
	manager = new ShellTaskManager((result) => notices.push(taskNotification(result)), vi.fn());
});

afterEach(async () => {
	await manager.close();
	await Promise.all([...logs].map((log) => rm(log, { force: true })));
	logs.clear();
	await rm(directory, { recursive: true, force: true });
});

function tool(backend = shell) {
	return createBashToolDefinition(directory, { backend, session: { tasks: manager } });
}

async function start(command: string, input: { timeout?: number; disable_timeout?: boolean } = {}) {
	const started = await tool().execute("shell", {
		command,
		description: "Test task",
		run_in_background: true,
		...input,
	});
	const id = required(started.details?.taskId);
	logs.add(required(started.details?.fullOutputPath));
	return { id, started };
}

it("shares task IDs, list results, deadlines and foreground detachment across Bash and PowerShell", async () => {
	const { runner } = await fixture();
	const context = runner.createToolContext("shell", undefined);
	const definitions = createCodingToolDefinitions(
		directory,
		undefined,
		{ ...shell, secondaryPowerShell: { ...shell, dialect: "pwsh" } },
		{ tasks: manager },
	);
	const bash = required(definitions.find(({ name }) => name === "bash"));
	const powerShell = required(definitions.find(({ name }) => name === "powershell"));
	const list = required(createTaskToolDefinitions(manager).find(({ name }) => name === "task_list"));
	const execute = async (tool: typeof bash, input: object) => {
		const result = await tool.execute(tool.name, input, undefined, undefined, context);
		logs.add(required(result.details?.fullOutputPath));
		return required(result.details?.taskId);
	};
	for (const [manual, timed] of [
		[bash, powerShell],
		[powerShell, bash],
	] as const) {
		const first = execute(manual, { command: gated, description: manual.name });
		await vi.waitFor(() => expect(manager.detachForeground()).toBe(true));
		const firstId = await first;
		const secondId = await execute(timed, {
			command: gated,
			description: timed.name,
			run_in_background: true,
			timeout: 0.5,
		});
		expect(secondId).not.toBe(firstId);
		expect(manager.runningCount).toBe(2);
		expect(await list.execute("list", {}, undefined, undefined, context)).toMatchObject({
			content: [{ text: expect.stringContaining(firstId) }],
			details: { count: 2 },
		});
		await vi.waitFor(() => expect(manager.get(secondId)?.task.status).toBe("timed_out"));
		await manager.stop(firstId, "Test ended");
	}
	expect(manager.runningCount).toBe(0);
	expect(manager.list(true, 20)).toHaveLength(4);
});

it("starts immediately, lists only active tasks by default, and reports live and completed output", async () => {
	const { id, started } = await start(gated);
	expect(started.content).toEqual([{ type: "text", text: expect.stringContaining("Started in the background.") }]);
	expect(manager.runningCount).toBe(1);
	const [list, output, stop] = createTaskToolDefinitions(manager);
	const listTool = required(list);
	const outputTool = required(output);
	const stopTool = required(stop);
	const { runner } = await fixture();
	const context = runner.createToolContext("task-tool", undefined);
	const execute = (tool: typeof listTool, input: object) =>
		tool.execute("task-tool", input, undefined, undefined, context);
	const outputPath = required(started.details?.fullOutputPath);
	expect((await stat(outputPath)).isFile()).toBe(true);
	await vi.waitFor(() => expect(manager.get(id)?.output.preview).toBe("starting\n"));
	expect(await execute(listTool, {})).toMatchObject({ details: { count: 1 } });
	expect(await execute(outputTool, { task_id: id })).toMatchObject({
		content: [{ text: expect.stringContaining("retrieval: in_progress") }],
		details: { taskId: id, status: "running", outputPath },
	});
	await writeFile(join(directory, "release"), "");
	await vi.waitFor(() => expect(notices).toHaveLength(1));
	expect(notices[0]?.content).toContain("starting\nfinished");
	expect(manager.runningCount).toBe(0);
	expect(await readFile(outputPath, "utf8")).toBe("starting\nfinished\n");
	expect(await execute(listTool, {})).toMatchObject({ details: { count: 0 } });
	expect(await execute(listTool, { all: true, limit: 1 })).toMatchObject({ details: { count: 1 } });
	expect(await execute(stopTool, { task_id: id })).toMatchObject({
		details: { taskId: id, status: "completed", alreadyFinished: true },
	});
	await expect(execute(outputTool, { task_id: "missing" })).rejects.toThrow('No background task with id "missing"');
	expect(notices).toHaveLength(1);
});

it("reports one failed terminal notice and caps both previews while preserving the complete log", async () => {
	const { id } = await start('process.stdout.write("START" + "a".repeat(70_000) + "END"); process.exitCode = 9;');
	await vi.waitFor(() => expect(notices).toHaveLength(1));
	const result = required(manager.get(id));
	expect(result.task).toMatchObject({ status: "failed", exitCode: 9 });
	expect(result.output).toMatchObject({ truncated: true, totalBytes: 70_008 });
	expect(Buffer.byteLength(result.output.preview)).toBeLessThanOrEqual(32 * 1024);
	expect(notices[0]?.content).toContain("Test task failed with exit code 9.");
	expect(notices[0]?.content).toContain('truncated="true"');
	expect(notices[0]?.content).toContain("END");
	expect(Buffer.byteLength(required(notices[0]).content)).toBeLessThan(3_500);
	expect(await readFile(required(result.output.path), "utf8")).toBe(`START${"a".repeat(70_000)}END`);
});

it("applies the background deadline but allows it to be disabled", async () => {
	const command = "setInterval(() => {}, 1000);";
	const timed = await start(command, { timeout: 0.06 });
	const untimed = await start(command, { timeout: 0.06, disable_timeout: true });
	await vi.waitFor(() => expect(notices).toHaveLength(1));
	expect(notices[0]?.details).toMatchObject({ taskId: timed.id, status: "timed_out" });
	expect(manager.get(untimed.id)?.task.status).toBe("running");
	const stop = required(createTaskToolDefinitions(manager).find((tool) => tool.name === "task_stop"));
	const { runner } = await fixture();
	const stopped = await stop.execute(
		"stop",
		{ task_id: untimed.id, reason: "No longer needed" },
		undefined,
		undefined,
		runner.createToolContext("stop", undefined),
	);
	expect(stopped).toMatchObject({
		content: [{ text: expect.stringContaining("stop_reason: No longer needed") }],
		details: { taskId: untimed.id, status: "killed", alreadyFinished: false },
	});
	expect(notices).toHaveLength(1);
});

it("defaults to ten minutes and clamps the two kinds of deadlines independently", async () => {
	const schedule = vi.spyOn(globalThis, "setTimeout");
	try {
		const normal = await start(gated);
		expect(schedule).toHaveBeenCalledWith(expect.any(Function), 600_000);
		const long = await start(gated, { timeout: 100_000 });
		expect(schedule).toHaveBeenCalledWith(expect.any(Function), 86_400_000);
		schedule.mockClear();
		const foreground = tool().execute("fg", { command: gated, timeout: 86_400, disable_timeout: true });
		expect(schedule).toHaveBeenCalledWith(expect.any(Function), 3_600_000);
		expect(manager.detachForeground()).toBe(true);
		expect(schedule).toHaveBeenCalledWith(expect.any(Function), 600_000);
		const detached = await foreground;
		logs.add(required(detached.details?.fullOutputPath));
		await Promise.all(
			[normal.id, long.id, required(detached.details?.taskId)].map((id) => manager.stop(id, "Test ended")),
		);
		expect(notices).toEqual([]);
	} finally {
		schedule.mockRestore();
	}
});

it("keeps foreground structured results and leaves small foreground commands without a task record", async () => {
	const result = await tool().execute("fg", { command: "console.log('foreground'); process.exitCode = 8;" });
	expect(result).toMatchObject({ isError: true, structuredContent: { exit_code: 8, output: "foreground\n" } });
	expect(result.details).toBeUndefined();
	expect(manager.list(true, 20)).toEqual([]);
	expect(notices).toEqual([]);
});

it("moves a foreground command and its existing output to the background when its deadline passes", async () => {
	let sawOutput = false;
	const pending = tool().execute(
		"tool",
		{ command: gated, timeout: 0.8, description: "Deadline task" },
		undefined,
		(update) => {
			if (update.content.some((item) => item.type === "text" && item.text.includes("starting"))) sawOutput = true;
		},
	);
	await vi.waitFor(() => expect(sawOutput).toBe(true));
	const detached = await pending;
	expect(detached.content[0]).toMatchObject({
		text: expect.stringContaining("The command reached its foreground deadline and was moved to the background."),
	});
	expect(detached.content[0]).toMatchObject({ text: expect.stringContaining("output so far:\nstarting") });
	const path = required(detached.details?.fullOutputPath);
	logs.add(path);
	expect(manager.runningCount).toBe(1);
	await writeFile(join(directory, "release"), "");
	await vi.waitFor(() => expect(notices[0]?.details.status).toBe("completed"));
	expect(await readFile(path, "utf8")).toBe("starting\nfinished\n");
});

it("validates a background description and keeps standalone and one-shot deadlines distinct", async () => {
	await expect(tool().execute("tool", { command: gated, run_in_background: true, description: " " })).rejects.toThrow(
		"`description` is required",
	);
	const standalone = createBashToolDefinition(directory, { backend: shell });
	expect(standalone.parameters.properties).not.toHaveProperty("run_in_background");
	const oneShot = createBashToolDefinition(directory, { backend: shell, session: {} });
	expect(oneShot.parameters.properties).not.toHaveProperty("run_in_background");
	expect(oneShot.description).toContain("Background execution is not available here.");
	await expect(oneShot.execute("tool", { command: gated, timeout: 0.05 })).rejects.toThrow("Command timed out");
	await expect(oneShot.execute("tool", { command: gated, run_in_background: true })).rejects.toThrow(
		"Background execution is not available here.",
	);
});
