import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentTools,
	getToolStateChanges,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { createToolSearchExtension } from "../../src/codemode/index.ts";
import { defineTool, type ExtensionAPI } from "../../src/extensions/index.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { mcpPeer, tool } from "../mcp/peer.ts";
import { fixture, required } from "./fixture.ts";

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const ai = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	return { ...ai, getToolStateChanges: vi.fn(ai.getToolStateChanges) };
});

const comparisons = vi.mocked(getToolStateChanges);
beforeEach(() => {
	comparisons.mockClear();
});

const probe = defineTool({
	name: "probe",
	label: "Probe",
	description: "Fixture probe",
	parameters: Type.Object({}),
	async execute() {
		return { content: [{ type: "text", text: "ok" }], details: undefined };
	},
});

const externalDeclaration = { name: "external", description: "Journal-only tool", parameters: { type: "object" } };

it("compares no declarations on a plain prompt or tool continuation with a warmed loadout", async () => {
	const { runtime, faux, payloads } = await fixture([fauxAssistantMessage("ok")], {
		activeTools: [],
		customTools: [probe],
		folding: false,
		payload: true,
	});
	await runtime.prompt("warm");
	expect(comparisons.mock.calls.length).toBeGreaterThan(0);
	comparisons.mockClear();
	faux.setResponses([
		fauxAssistantMessage("unchanged"),
		fauxAssistantMessage(fauxToolCall("probe", {})),
		fauxAssistantMessage("done"),
	]);
	await runtime.prompt("unchanged");
	await runtime.prompt("call the probe");
	expect(payloads).toHaveLength(4);
	expect(payloads.at(-1)).toContainEqual(expect.objectContaining({ role: "toolResult", isError: false }));
	expect(comparisons).toHaveBeenCalledTimes(0);
});

it("snapshots sampling options until the tool is registered again", async () => {
	const sampling: { type: "json_schema"; strict: "prefer" | "require" } = { type: "json_schema", strict: "prefer" };
	const definition = { ...probe, constrainedSampling: sampling };
	let api: ExtensionAPI | undefined;
	const { runtime, payloads } = await fixture(
		Array.from({ length: 3 }, () => fauxAssistantMessage("ok")),
		{
			activeTools: [],
			folding: false,
			payload: true,
			extensions: [
				(pi) => {
					api = pi;
					pi.registerTool(definition);
				},
			],
		},
	);
	await runtime.prompt("warm");
	comparisons.mockClear();
	sampling.strict = "require";
	await runtime.prompt("same catalogue");
	expect(comparisons).toHaveBeenCalledTimes(0);
	const sent = () => getCurrentTools(required(payloads.at(-1)));
	expect(sent()).toMatchObject([{ name: "probe", constrainedSampling: { strict: "prefer" } }]);
	required(api).registerTool(definition);
	await runtime.prompt("refreshed catalogue");
	expect(sent()).toMatchObject([{ name: "probe", constrainedSampling: { strict: "require" } }]);
});

it("renders changed run sections on continuation while skipping unchanged tools", async () => {
	let sections: Record<string, string> | undefined;
	const { runtime, payloads } = await fixture(
		[fauxAssistantMessage(fauxToolCall("probe", {})), fauxAssistantMessage("ok")],
		{
			folding: false,
			activeTools: [],
			payload: true,
			extensions: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						sections = event.systemPromptOptions.sections;
						sections.status = "Before the call";
					});
					pi.registerTool({
						...probe,
						execute: (...args) => {
							required(sections).status = "After the call";
							comparisons.mockClear();
							return probe.execute(...args);
						},
					});
				},
			],
		},
	);
	await runtime.prompt("call the probe");
	expect(getCurrentSystemMessage(required(payloads[0]))?.sections?.status).toContain("Before the call");
	expect(getCurrentSystemMessage(required(payloads[1]))?.sections?.status).toContain("After the call");
	expect(comparisons).toHaveBeenCalledTimes(0);
});

it("honors a replacement patch until a later tool patch changes journaled state in place", async () => {
	let replace = true;
	const { runtime, session, payloads } = await fixture(
		Array.from({ length: 3 }, () => fauxAssistantMessage("ok")),
		{
			activeTools: ["read"],
			folding: false,
			payload: true,
			extensions: [
				(pi) => {
					pi.on("message_end", ({ message }) => {
						if (message.role !== "system" || !replace) return;
						replace = false;
						return { message: { ...message, toolsAdded: [externalDeclaration] } };
					});
				},
			],
		},
	);
	await runtime.prompt("replace the first patch");
	const state = session.getSystemState();
	const snapshot = state.tools;
	comparisons.mockClear();
	await runtime.prompt("keep the replacement");
	expect(comparisons).toHaveBeenCalledTimes(0);
	expect(getCurrentTools(required(payloads.at(-1)))).toEqual([externalDeclaration]);

	await session.appendMessage({ role: "system", content: "", toolsRemoved: [{ name: "external" }], timestamp: 0 });
	expect(session.getSystemState()).toBe(state);
	expect(state.tools).not.toBe(snapshot);
	expect(snapshot.get("external")).toEqual(externalDeclaration);
	await runtime.prompt("reconcile the new journal state");
	expect(comparisons.mock.calls.length).toBeGreaterThan(0);
	expect(getCurrentTools(required(payloads.at(-1))).map(({ name }) => name)).toEqual(["read"]);
});

it("rechecks tools after a checkpoint, fork, resume and reload", async () => {
	let description = "Original probe";
	const { runtime, payloads } = await fixture(
		Array.from({ length: 8 }, () => fauxAssistantMessage("ok")),
		{
			folding: false,
			persist: true,
			payload: true,
			activeTools: [],
			extensions: [(pi) => pi.registerTool({ ...probe, description })],
		},
	);
	const sent = () => getCurrentTools(required(payloads.at(-1)));
	const journal = () => runtime.sessionManager;
	await runtime.prompt("warm");
	const original = required(journal().getSessionFile());
	const forkAt = required(journal().getLeafId());
	const before = journal().getSystemState();
	const snapshot = before.tools;
	await journal().appendCompaction("Checkpoint", null, 0, undefined, false, undefined, {
		...before.head(),
		toolsAdded: [externalDeclaration],
	});
	expect(journal().getSystemState().tools).not.toBe(snapshot);
	await runtime.prompt("use the checkpoint");
	expect(sent()).toMatchObject([{ name: "probe", description: "Original probe" }]);
	expect(
		journal()
			.getProjectionView()
			.messages.findLast(({ role }) => role === "system"),
	).toMatchObject({
		toolsRemoved: [{ name: "external" }],
		toolsAdded: [{ name: "probe" }],
	});
	for (const operation of ["fork", "resume", "reload"]) {
		const previous = journal().getSystemState().tools;
		if (operation === "fork") await runtime.fork(forkAt, { position: "at" });
		if (operation === "resume") await runtime.switchSession(original);
		if (operation === "reload") {
			description = "Reloaded probe";
			await runtime.reload();
			expect(journal().getSystemState().tools).toBe(previous);
		} else {
			expect(journal().getSystemState().tools).not.toBe(previous);
		}
		comparisons.mockClear();
		await runtime.prompt("reconcile after transition");
		expect(sent()).toMatchObject([{ name: "probe", description }]);
		expect(comparisons.mock.calls.length).toBeGreaterThan(0);
		comparisons.mockClear();
		await runtime.prompt("same loadout after transition");
		expect(comparisons).toHaveBeenCalledTimes(0);
	}
});

it("rechecks a refreshed MCP catalogue and journals a newly discovered tool on continuation", async () => {
	const peer = await mcpPeer([tool("before")]);
	const name = "mcp__fixture__after";
	const { runtime, faux, payloads } = await fixture([], {
		folding: false,
		activeTools: ["tool_search"],
		payload: true,
		extensions: [
			createToolSearchExtension(),
			createMcpExtension({ createTransport: () => peer.client }),
			(pi) => pi.registerMcpServer("fixture", { command: "in-memory", exposure: "deferred" }),
		],
	});
	await vi.waitFor(() => expect(runtime.getAllTools().map((item) => item.name)).toContain("mcp__fixture__before"));
	faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
	await runtime.prompt("warm");
	comparisons.mockClear();
	await runtime.prompt("unchanged");
	expect(comparisons).toHaveBeenCalledTimes(0);
	await peer.change([tool("after", "New catalogue tool")]);
	await vi.waitFor(() => expect(runtime.getAllTools().map((item) => item.name)).toContain(name));
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("tool_search", { query: name, limit: 1 })),
		fauxAssistantMessage("found"),
	]);
	await runtime.prompt("look up the new MCP tool");
	expect(comparisons.mock.calls.length).toBeGreaterThan(0);
	expect(getCurrentTools(required(payloads.at(-1)))).toContainEqual(expect.objectContaining({ name }));
	expect(runtime.sessionManager.getProjectionView().messages.findLast(({ role }) => role === "system")).toMatchObject({
		toolsAdded: [expect.objectContaining({ name })],
	});
});
