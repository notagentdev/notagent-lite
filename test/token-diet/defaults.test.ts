import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { convertToLlm } from "../../src/core/request.ts";
import { buildSystemPrompt } from "../../src/resources/system-prompt.ts";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "../../src/tools/index.ts";
import { fixture, required } from "../core/fixture.ts";

it("sends the ordinary system prompt, complete tool results and unmodified conversation with experiments off", async () => {
	const content = "original evidence\n".repeat(1000);
	const write = { path: "data", content };
	const edit = { path: "data", edits: [{ oldText: content, newText: "updated" }] };
	const read = { path: "data" };
	const { runtime, cwd, payloads, session, model } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("write", write)),
			fauxAssistantMessage(fauxToolCall("read", read)),
			fauxAssistantMessage(fauxToolCall("read", read)),
			fauxAssistantMessage(fauxToolCall("read", read)),
			fauxAssistantMessage(fauxToolCall("edit", edit)),
			fauxAssistantMessage("Done"),
		],
		{ payload: true, activeTools: ["read", "write", "edit"], folding: false },
	);
	await writeFile(join(cwd, "APPEND_SYSTEM.md"), content);
	await runtime.reload();
	const writeTool = createWriteToolDefinition(cwd);
	const readTool = createReadToolDefinition(cwd);
	const editTool = createEditToolDefinition(cwd);
	const definitions = [readTool, writeTool, editTool];
	const basePrompt = buildSystemPrompt({
		cwd,
		selectedTools: runtime.getActiveTools(),
		toolSnippets: Object.fromEntries(definitions.map((t) => [t.name, t.promptSnippet ?? ""])),
		toolGuidelines: Object.fromEntries(definitions.map((t) => [t.name, t.promptGuidelines ?? []])),
		appendSystemPrompt: runtime.resourceLoader.getAppendSystemPrompt().join("\n\n"),
		contextFiles: runtime.resourceLoader.getContextFiles(),
		model: { id: model.id, name: model.name, provider: model.provider },
	});
	expect(basePrompt).toContain(content.trim());
	const wrote = await writeTool.execute("write", write);
	const fullRead = await readTool.execute("read", read);
	const edited = await editTool.execute("edit", edit);
	await runtime.prompt("Verify the change");
	const payload = required(payloads.at(-1));
	const head = required(payload.find((m) => m.role === "system"));
	expect(getSystemMessageText(head)).toBe(basePrompt);
	expect(payload.filter((m) => m.role === "toolResult").map((m) => m.content)).toEqual([
		wrote.content,
		fullRead.content,
		fullRead.content,
		fullRead.content,
		edited.content,
	]);
	expect(payload).toEqual(convertToLlm(session.getProjectionView().messages.slice(0, -1)));
});
