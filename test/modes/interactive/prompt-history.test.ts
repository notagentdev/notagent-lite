import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { appendPromptHistory, readPromptHistory } from "../../../src/modes/interactive/prompt-history.ts";
import { SessionManager } from "../../../src/session/index.ts";
import { fixture, required } from "../../core/fixture.ts";
import { start } from "./harness.ts";

const openApps: { stop: AbortController; closed: Promise<number> }[] = [];
afterEach(async () => {
	for (const { stop, closed } of openApps.splice(0)) {
		stop.abort();
		await closed;
	}
});

async function historyApp(
	agentDir?: string,
	persistence: "save-all" | "none" = "save-all",
	resume?: (cwd: string) => Promise<string>,
	testNotifications = false,
) {
	const { runtime, cwd } = await fixture([fauxAssistantMessage("Recorded answer")], {
		persist: true,
		settings: { history: { persistence } },
	});
	if (resume) await runtime.switchSession(await resume(cwd));
	const stop = new AbortController();
	const dir = agentDir ?? cwd;
	const ui = await start(runtime, { agentDir: dir, signal: stop.signal, testHistory: true, testNotifications });
	openApps.push({ stop, closed: ui.closed });
	return {
		...ui,
		runtime,
		historyPath: join(dir, "history.jsonl"),
		up() {
			ui.terminal.key("\x1b[A");
			return runtime.extensionRunner.getUIContext().getEditorText();
		},
		async exit() {
			runtime.extensionRunner.getUIContext().setEditorText("");
			ui.terminal.key("\x04");
			expect(await ui.closed).toBe(0);
		},
	};
}

it("recalls saved prompts in a new session", async () => {
	const { cwd } = await fixture();
	const one = await historyApp(cwd);
	one.terminal.enter("The resumed session's prompt");
	await one.see("Recorded answer");
	await one.exit();

	const two = await historyApp(cwd);
	expect(two.up()).toBe("The resumed session's prompt");
	two.runtime.extensionRunner.getUIContext().setEditorText("");
	two.terminal.enter("A more recent session's prompt");
	await two.see("Recorded answer");
	const twoId = two.runtime.sessionId;
	await two.exit();

	const rows = await readPromptHistory(two.historyPath);
	expect(rows).toEqual([
		{ session_id: one.runtime.sessionId, ts: expect.any(Number), text: "The resumed session's prompt" },
		{ session_id: twoId, ts: expect.any(Number), text: "A more recent session's prompt" },
	]);
});

it("puts the resumed session's journal prompts ahead of newer saved prompts from another session", async () => {
	const { cwd } = await fixture();
	await appendPromptHistory(join(cwd, "history.jsonl"), { session_id: "other", ts: 2, text: "Newer global prompt" }, 0);
	const resumed = await historyApp(cwd, "save-all", async (workspace) => {
		const journal = SessionManager.create(workspace, workspace);
		await journal.appendMessage({ role: "user", content: "Older local prompt", timestamp: 1 });
		await journal.close();
		return required(journal.getSessionFile());
	});
	expect(resumed.up()).toBe("Older local prompt");
	expect(resumed.up()).toBe("Newer global prompt");
	await resumed.exit();
});

it("does not load or write the history file when persistence is disabled", async () => {
	const { cwd } = await fixture();
	const path = join(cwd, "history.jsonl");
	await appendPromptHistory(path, { session_id: "older", ts: 1, text: "Private history" }, 0);
	const before = await readFile(path);
	const inactive = await historyApp(cwd, "none");
	expect(inactive.up()).toBe("");
	inactive.terminal.enter("Do not persist");
	await inactive.see("Recorded answer");
	expect(inactive.up()).toBe("Do not persist");
	await inactive.exit();
	expect(await readFile(path)).toEqual(before);
});

it("serializes simultaneous writers and stores every submitted line independently", async () => {
	const { cwd } = await fixture();
	const path = join(cwd, "history.jsonl");
	const rows = [...Array<number>(16).keys()].map((value) => ({
		session_id: `session-${value % 2}`,
		ts: value,
		text: `Some input\n${value} λ`,
	}));
	await Promise.all(rows.map((row) => appendPromptHistory(path, row, 0)));
	expect((await readPromptHistory(path)).sort((a, b) => a.ts - b.ts)).toEqual(rows);
	if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("evicts the oldest complete records, but not for a prompt that takes more than half of the space", async () => {
	const { cwd } = await fixture();
	const path = join(cwd, "history.jsonl");
	const record = (ts: number, text = "abc") => ({ session_id: "session", ts, text });
	for (const time of [1, 2, 3, 4]) await appendPromptHistory(path, record(time), 165);
	expect(await readPromptHistory(path)).toEqual([record(3), record(4)]);
	const large = record(5, "🙂".repeat(100));
	await appendPromptHistory(path, large, 165);
	expect(await readPromptHistory(path)).toEqual([record(3), record(4)]);
	const half = record(6, "x".repeat(40));
	await appendPromptHistory(path, half, 165);
	expect(await readPromptHistory(path)).toEqual([record(4), half]);
	if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("skips invalid UTF-8, malformed JSON and a torn last line while preserving valid prompts", async () => {
	const { cwd } = await fixture();
	const path = join(cwd, "history.jsonl");
	const valid = { session_id: "one", ts: 1, text: "valid" };
	const invalid = Buffer.from(`${JSON.stringify({ ...valid, text: "!" })}\n`);
	invalid[invalid.indexOf(33)] = 255;
	await writeFile(path, Buffer.concat([Buffer.from(`broken\n${JSON.stringify(valid)}\n`), invalid, Buffer.from("{")]));
	const next = { session_id: "two", ts: 2, text: "new" };
	await appendPromptHistory(path, next, 1000);
	expect(await readPromptHistory(path)).toEqual([valid, next]);
	if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("writes independent records from two running interactive instances", async () => {
	const { cwd } = await fixture();
	const one = await historyApp(cwd);
	const two = await historyApp(cwd);
	one.terminal.enter("Independent prompt A");
	two.terminal.enter("Independent prompt B");
	await Promise.all([one.see("Recorded answer"), two.see("Recorded answer")]);
	await Promise.all([one.exit(), two.exit()]);
	expect(await readPromptHistory(one.historyPath)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ session_id: one.runtime.sessionId, text: "Independent prompt A" }),
			expect.objectContaining({ session_id: two.runtime.sessionId, text: "Independent prompt B" }),
		]),
	);
});

it("changes both switches from the settings selector and immediately hides persisted prompts", async () => {
	const { cwd } = await fixture();
	const path = join(cwd, "history.jsonl");
	await appendPromptHistory(path, { session_id: "other", ts: 1, text: "Old persisted prompt" }, 0);
	const ui = await historyApp(cwd, "save-all", undefined, true);
	ui.terminal.enter("/settings");
	await ui.see("Save prompt history");
	for (let index = 0; index < 5; index++) ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	expect(ui.runtime.settingsManager.getGlobalSettings()).toMatchObject({
		history: { persistence: "none" },
		notifications: { enabled: false },
	});
	ui.terminal.key("\x1b");
	expect(ui.up()).toBe("/settings");
	expect(ui.up()).toBe("/settings");
	ui.runtime.extensionRunner.getUIContext().setEditorText("");
	ui.terminal.enter("After disabling history");
	await ui.see("Recorded answer");
	await ui.exit();
	expect((await readPromptHistory(path)).map(({ text }) => text)).toEqual(["Old persisted prompt", "/settings"]);
});
