import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@notagent-lite/tui";
import { expect, it, vi } from "vitest";
import codemode from "../../../src/codemode/index.ts";
import { TranscriptFeed } from "../../../src/modes/interactive/transcript-feed.ts";
import { fixture } from "../../core/fixture.ts";
import { harness } from "../../ui/transcript-helpers.ts";

it("renders nested calls only within the parent tool row both live and on replay", async () => {
	const { runtime, cwd } = await fixture(
		[
			fauxAssistantMessage(
				fauxToolCall("codemode", {
					code: 'await tools.write({path: "a.txt", content: "one"}); await tools.write({path: "b.txt", content: "two"})',
				}),
			),
			fauxAssistantMessage("done"),
		],
		{ activeTools: ["codemode", "write"], extensions: [codemode] },
	);
	const { transcript } = harness({ cwd });
	const rows = vi.spyOn(transcript, "upsert");
	const feed = new TranscriptFeed(transcript, runtime);
	const seenToolIds = () =>
		new Set(rows.mock.calls.flatMap(([item]) => (item.kind === "tool" ? [item.toolCallId] : [])));
	runtime.subscribe((event) => feed.event(event));
	await runtime.prompt("work");
	const liveRows = transcript.render(110).slice();
	const liveTools = seenToolIds();
	expect(liveTools.size).toBe(1);
	rows.mockClear();
	feed.replay();
	expect(seenToolIds()).toEqual(liveTools);
	expect(transcript.render(110)).toEqual(liveRows);
});

it("draws a read of a loaded skill's file as its own skill row, live and on replay", async () => {
	const { runtime, cwd } = await fixture([
		fauxAssistantMessage([
			fauxToolCall("read", { path: "notes.txt" }),
			fauxToolCall("read", { path: "skills/demo/SKILL.md" }),
		]),
		fauxAssistantMessage("done"),
	]);
	await mkdir(join(cwd, "skills", "demo"), { recursive: true });
	await writeFile(
		join(cwd, "skills", "demo", "SKILL.md"),
		`---\nname: demo\ndescription: Demo skill\n---\n${"step ".repeat(400)}`,
	);
	await writeFile(join(cwd, "notes.txt"), "plain notes");
	await runtime.resourceLoader.reload();
	const { transcript } = harness({ cwd });
	const feed = new TranscriptFeed(transcript, runtime);
	runtime.subscribe((event) => feed.event(event));
	await runtime.prompt("use the skill");
	const live = transcript.render(110).map(stripTerminalSequences);
	const text = live.join("\n");
	expect(text).toMatch(/Skill \(demo\)/);
	expect(text).toMatch(/loaded \d+(\.\d)?k? tokens/);
	expect(text).toContain("notes.txt");
	expect(text).not.toContain("SKILL.md");
	feed.replay();
	// A replayed explore block shows no running time; the skill row is the same.
	const replayed = transcript.render(110).map(stripTerminalSequences);
	expect(replayed.slice(live.findIndex((row) => row.includes("Skill (demo)")))).toEqual(
		live.slice(live.findIndex((row) => row.includes("Skill (demo)"))),
	);
});

it("keeps the whole text of a skill that contains a closing skill tag out of the user message", async () => {
	const { runtime, cwd } = await fixture([fauxAssistantMessage("done")]);
	await mkdir(join(cwd, "skills", "demo"), { recursive: true });
	await writeFile(
		join(cwd, "skills", "demo", "SKILL.md"),
		"---\nname: demo\ndescription: Demo skill\n---\nWrite `</skill>` last:\n</skill>\n\nREST OF THE SKILL",
	);
	await runtime.resourceLoader.reload();
	const { transcript } = harness({ cwd });
	const rows = vi.spyOn(transcript, "upsert");
	const feed = new TranscriptFeed(transcript, runtime);
	runtime.subscribe((event) => feed.event(event));
	await runtime.prompt("/skill:demo now please");
	const items = rows.mock.calls.map(([item]) => item);
	expect(items.find(({ kind }) => kind === "skill")).toMatchObject({
		name: "demo",
		content: expect.stringContaining("REST OF THE SKILL"),
	});
	expect(items.filter(({ kind }) => kind === "user")).toMatchObject([{ text: "now please" }]);
});
