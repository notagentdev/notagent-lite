import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@notagent-lite/tui";
import { expect, it, vi } from "vitest";
import type { ClaudeHook, ClaudeHookEvent } from "../../../src/hooks/index.ts";
import { MessageDisplay } from "../../../src/modes/interactive/message-display.ts";
import type { AssistantItem } from "../../../src/ui/index.ts";
import { fixture } from "../../core/fixture.ts";
import { start } from "./harness.ts";

function hook(event: ClaudeHookEvent, body: string): ClaudeHook {
	const command = `let text="";process.stdin.on("data",(part)=>text+=part).on("end",()=>{const input=JSON.parse(text);${body}})`;
	const origin = { kind: "settings", source: "test/settings.json", anchor: "/" } as const;
	return { event, handler: { type: "command", command }, origin };
}

function item(text: string, streaming: boolean): AssistantItem {
	return {
		kind: "assistant",
		id: "a",
		revision: 0,
		content: [{ type: "text", text }],
		stopReason: "stop",
		streaming,
	};
}

const shown = ({ content }: AssistantItem) =>
	content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

it("sends whole lines in batches, one at a time, and ends with a final batch", async () => {
	const calls: { index: number; final: boolean; delta: string; release: () => void }[] = [];
	const views: string[] = [];
	const display = new MessageDisplay(
		(...[, index, final, delta]) =>
			new Promise((resolve) => {
				calls.push({ index, final, delta, release: () => resolve(delta.toUpperCase()) });
			}),
		(view) => views.push(shown(view)),
	);
	expect(shown(display.update(item("one\ntw", true)))).toBe("");
	expect(calls).toMatchObject([{ index: 0, final: false, delta: "one\n" }]);
	display.update(item("one\ntwo\nthr", true));
	display.update(item("one\ntwo\nthree\n", true));
	expect(calls).toHaveLength(1);
	calls[0]?.release();
	await vi.waitFor(() => expect(calls).toHaveLength(2));
	expect(calls[1]).toMatchObject({ index: 1, final: false, delta: "two\nthree\n" });
	calls[1]?.release();
	await vi.waitFor(() => expect(views.at(-1)).toBe("ONE\nTWO\nTHREE\n"));
	expect(shown(display.update(item("one\ntwo\nthree\n", false)))).toBe("ONE\nTWO\nTHREE\n");
	expect(calls[2]).toMatchObject({ index: 2, final: true, delta: "" });
	calls[2]?.release();
	display.update(item("one\ntwo\nthree\n", false));
	await vi.waitFor(() => expect(views).toHaveLength(3));
	expect(calls).toHaveLength(3);
});

it("shows the replaced text, hook messages and the hook list, and keeps the original in the session", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("plain answer")], {
		mode: "tui",
		claudeHooks: {
			files: [],
			hooks: [
				hook(
					"MessageDisplay",
					'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:input.delta.toUpperCase()}}));',
				),
				hook("Stop", 'process.stdout.write(JSON.stringify({systemMessage:"remember the changelog"}));'),
				hook("WorktreeCreate", ""),
			],
		},
	});
	const ui = await start(runtime);
	try {
		ui.terminal.enter("go");
		await ui.see("PLAIN ANSWER");
		await ui.see("Stop says: remember the changelog");
		expect(ui.screen()).not.toContain("plain answer");
		expect(JSON.stringify(runtime.messages)).toContain("plain answer");
		ui.terminal.enter("/hooks");
		await ui.seeWrapped("this event does not occur here");
		expect(stripTerminalSequences(ui.screen())).toContain("MessageDisplay · test/settings.json · command");
	} finally {
		await ui.quit();
	}
});
