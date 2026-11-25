import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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
