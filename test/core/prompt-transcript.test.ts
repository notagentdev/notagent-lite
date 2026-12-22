import { fauxAssistantMessage, getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { defineTool } from "../../src/extensions/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

const lookup = defineTool({
	name: "lookup_fixture",
	label: "Fixture lookup",
	description: "Look up a fixture value",
	parameters: Type.Object({}),
	async execute() {
		return { content: [{ type: "text", text: "found" }], details: undefined };
	},
});

it("records one patch before the user, replays a sibling branch, and starts the fork with its own prompt state", async () => {
	let revision = 0;
	const { runtime, payloads } = await fixture(
		Array.from({ length: 5 }, () => fauxAssistantMessage("reply")),
		{
			payload: true,
			persist: true,
			folding: false,
			activeTools: ["read"],
			extensions: [
				(pi) => {
					pi.registerTool({ ...lookup, defaultActive: false });
					pi.on("before_agent_start", (event) => {
						if (revision === 0) event.systemPromptOptions.sections.fixture = "old text";
						if (revision === 1) event.systemPromptOptions.selectedTools = [lookup.name];
					});
				},
			],
		},
	);
	await runtime.prompt("first");
	const firstLeaf = required(runtime.sessionManager.getLeafId());
	const initial = required(payloads[0]?.[0]);
	expect(initial).toMatchObject({
		role: "system",
		sections: { fixture: expect.stringContaining("old text") },
		toolsAdded: [{ name: "read" }],
	});
	revision = 1;
	await runtime.prompt("second");
	const changed = required(payloads[1]);
	expect(changed.map(({ role }) => role)).toEqual(["system", "user", "assistant", "system", "user"]);
	expect(changed[3]).toMatchObject({
		role: "system",
		content: "",
		sections: { fixture: null },
		toolsAdded: [{ name: lookup.name }],
		toolsRemoved: [{ name: "read" }],
	});
	expect(getCurrentTools(changed).map(({ name }) => name)).toEqual([lookup.name]);
	await runtime.prompt("same state");
	expect(payloads[2]?.filter(({ role }) => role === "system")).toHaveLength(2);

	revision = 0;
	await runtime.navigateTree(firstLeaf);
	await runtime.prompt("on sibling");
	expect(payloads[3]?.filter(({ role }) => role === "system")).toEqual([initial]);
	expect(getCurrentSystemMessage(required(payloads[3]))?.sections?.fixture).toContain("old text");

	await runtime.fork(firstLeaf, { position: "at" });
	await runtime.prompt("on fork");
	expect(payloads[4]?.filter(({ role }) => role === "system")).toEqual([initial]);
});

it("lets both context phases observe their pi views and hides declarations only in the provider projection", async () => {
	let hide = true;
	let systemSnapshots: string[][] = [];
	const { runtime, payloads } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")], {
		payload: true,
		folding: false,
		activeTools: ["read"],
		extensions: [
			(pi) => {
				pi.registerTool({
					...lookup,
					prepareLoadout: () => ({ hiddenDeclarations: hide ? [lookup.name] : [] }),
				});
				pi.on("context", ({ messages }) => {
					expect(messages.every(({ role }) => role !== "system")).toBe(true);
				});
				pi.on("context_with_system", ({ messages }) => {
					systemSnapshots.push(getCurrentTools(messages).map(({ name }) => name));
				});
			},
		],
	});
	await runtime.prompt("first");
	expect(systemSnapshots).toEqual([["read", lookup.name]]);
	expect(getCurrentTools(runtime.messages).map(({ name }) => name)).toEqual(["read", lookup.name]);
	expect(getCurrentTools(required(payloads[0])).map(({ name }) => name)).toEqual(["read"]);
	hide = false;
	runtime.setActiveTools(["read"]);
	runtime.setActiveTools(["read", lookup.name]);
	systemSnapshots = [];
	await runtime.prompt("second");
	expect(systemSnapshots).toEqual([["read", lookup.name]]);
	expect(getCurrentTools(required(payloads[1])).map(({ name }) => name)).toEqual(["read", lookup.name]);
	expect(runtime.messages.filter(({ role }) => role === "system")).toHaveLength(1);
});

it("passes current prompt and tool state to the summarizer and saves the structured checkpoint", async () => {
	const { runtime, payloads, session } = await fixture(
		[
			fauxAssistantMessage("prior reply ".repeat(100)),
			fauxAssistantMessage("reply"),
			fauxAssistantMessage("checkpoint"),
		],
		{
			payload: true,
			folding: false,
			activeTools: ["read"],
			customTools: [{ ...lookup, defaultActive: false }],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
		},
	);
	await runtime.prompt("first");
	await runtime.prompt("second");
	runtime.setActiveTools([lookup.name]);
	await runtime.compact();
	const request = required(payloads[2]);
	expect(getCurrentTools(request)).toEqual([]);
	// The summary request carries the conversation only, as in pi: no session prompt and no tool declarations.
	expect(text(request.at(-1))).not.toContain(lookup.name);
	expect(text(request.at(-1))).not.toContain("<session_system_state>");
	const checkpoint = session.getBranch().findLast((entry) => entry.type === "compaction");
	expect(checkpoint).toMatchObject({ systemMessage: { role: "system", toolsAdded: [{ name: lookup.name }] } });
	expect(runtime.messages[0]).toEqual(checkpoint?.systemMessage);
});

it("summarizes the source branch from its conversation alone and resumes from the target's system state", async () => {
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("source branch reply"),
			fauxAssistantMessage("branch summary"),
			fauxAssistantMessage("target reply"),
		],
		{
			payload: true,
			folding: false,
			activeTools: ["read"],
			customTools: [{ ...lookup, defaultActive: false }],
		},
	);
	await runtime.prompt("target");
	const target = required(runtime.sessionManager.getLeafId());
	runtime.setActiveTools([lookup.name]);
	await runtime.prompt("source");
	const navigation = await runtime.navigateTree(target, { summarize: true });
	expect(navigation.summaryEntry?.summary).toContain("branch summary");
	expect(text(required(payloads[2]).at(-1))).not.toContain(lookup.name);
	expect(getCurrentTools(required(payloads[2]))).toEqual([]);
	await runtime.prompt("back on target");
	const request = required(payloads[3]);
	expect(getCurrentTools(request).map(({ name }) => name)).toEqual(["read"]);
	expect(request.filter(({ role }) => role === "system")).toHaveLength(1);
});

it("names the selected model in the system prompt and patches only that section after a model switch", async () => {
	const { runtime, payloads, models } = await fixture(
		[fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")],
		{ payload: true, folding: false, models: [{ id: "first", name: "First Model" }, { id: "second" }] },
	);
	await runtime.prompt("first");
	const head = required(payloads[0]?.[0]);
	expect(head).toMatchObject({
		role: "system",
		sections: {
			model: "<model>\nYou are powered by the model First Model (id: first, provider: runtime-test).\n</model>",
		},
	});
	await runtime.setModel(required(models.getModel("runtime-test", "second")));
	await runtime.prompt("second");
	const switched = required(payloads[1]);
	// The head stays byte-identical; a patch with only the model section follows the earlier turn.
	expect(switched[0]).toEqual(head);
	const patches = switched.filter(({ role }, index) => role === "system" && index > 0);
	expect(patches).toHaveLength(1);
	expect(patches[0]).toMatchObject({
		sections: { model: "<model>\nYou are powered by the model second (provider: runtime-test).\n</model>" },
	});
	expect(Object.keys((patches[0] as { sections: object }).sections)).toEqual(["model"]);
	expect(getCurrentSystemMessage(switched)?.sections?.model).toContain("model second (provider: runtime-test)");
});

it("keeps the sections of the run that queued a follow-up when the follow-up drains in its own run", async () => {
	const streaming = deferred();
	const answer = deferred();
	const entered = deferred();
	const release = deferred();
	const { runtime, payloads } = await fixture(
		[
			async () => {
				streaming.resolve();
				await answer.promise;
				return fauxAssistantMessage("first answer");
			},
			fauxAssistantMessage("follow-up answer"),
		],
		{
			payload: true,
			folding: false,
			extensions: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.fixture = "from before_agent_start";
					});
					pi.on("input", async ({ text }) => {
						if (text !== "later") return;
						entered.resolve();
						await release.promise;
					});
				},
			],
		},
	);
	const run = runtime.prompt("initial");
	await streaming.promise;
	const followUp = runtime.followUp("later");
	await entered.promise;
	answer.resolve();
	await run;
	release.resolve();
	await followUp;
	await runtime.waitForIdle();
	const drained = required(payloads[1]);
	expect(drained.filter(({ role }) => role === "system")).toHaveLength(1);
	expect(getCurrentSystemMessage(drained)?.sections?.fixture).toContain("from before_agent_start");
});

it("gives before_agent_start and getSystemPromptOptions the selected model", async () => {
	const seen: { model?: string; prompt: string }[] = [];
	let options: string | undefined;
	const { runtime } = await fixture([fauxAssistantMessage("reply")], {
		models: [{ id: "first", name: "First Model" }],
		extensions: [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					seen.push({ model: event.systemPromptOptions.model?.id, prompt: event.systemPrompt });
				});
				pi.registerCommand("options", {
					description: "Read the prompt options",
					handler: async (...[, ctx]) => {
						options = ctx.getSystemPromptOptions().model?.name;
					},
				});
			},
		],
	});
	await runtime.prompt("go");
	await runtime.prompt("/options");
	expect(seen).toEqual([
		{ model: "first", prompt: expect.stringContaining("<model>\nYou are powered by the model First Model") },
	]);
	expect(options).toBe("First Model");
});
