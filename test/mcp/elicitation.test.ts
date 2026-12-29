import { writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { isJsonRpcRequest } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { expect, it } from "vitest";
import { getAgentPaths, isRecord } from "../../src/config/index.ts";
import { createNoopUI, type ExtensionUIContext } from "../../src/extensions/index.ts";
import type { ClaudeHook, ClaudeHookEvent } from "../../src/hooks/index.ts";
import { askUser, readElicitation } from "../../src/mcp/elicitation.ts";
import { createMcpExtension } from "../../src/mcp/index.ts";
import { fixture } from "../core/fixture.ts";
import { tempMcpDir } from "./fixture.ts";
import { tool } from "./peer.ts";

const form = (properties: object, required: string[] = []) =>
	readElicitation("tracker", {
		message: "Which project?",
		requestedSchema: { type: "object", properties, required },
	});

/** Answers dialogs in order and records what they showed. */
function dialogs(...answers: (string | undefined)[]) {
	const shown: string[] = [];
	const next = async (title: string, extra: string) => {
		shown.push(`${title}|${extra}`);
		return answers.shift();
	};
	const ui = {
		select: (title: string, options: string[]) => next(title, options.join(",")),
		input: (title: string, placeholder = "") => next(title, placeholder),
		notify: (message: string) => void shown.push(message),
	};
	return { ui, shown };
}

const signal = new AbortController().signal;
const open = async () => true;

it("asks for every field of a form and repeats a question with an invalid answer", async () => {
	const { ui, shown } = dialogs("Answer", "x", "high", "7", "3", "No", "Red (2)", "One, two", "");
	const request = form(
		{
			key: { type: "string", title: "Key", description: "Short name", minLength: 2 },
			count: { type: "integer", maximum: 5 },
			urgent: { type: "boolean", default: true },
			color: { type: "string", enum: ["r1", "r2"], enumNames: ["Red", "Red"] },
			tags: {
				type: "array",
				items: {
					anyOf: [
						{ const: "1", title: "One" },
						{ const: "2", title: "two" },
					],
				},
			},
			note: { type: "string" },
		},
		["key", "count", "urgent", "color"],
	);
	expect(await askUser(request, ui, open, signal)).toEqual({
		action: "accept",
		content: { key: "high", count: 3, urgent: false, color: "r2", tags: ["1", "2"] },
	});
	expect(shown[0]).toBe('MCP server "tracker" asks:\nWhich project?|Answer,Decline');
	expect(shown[1]).toBe("Key: Short name|");
	expect(shown[2]).toContain("at least 2");
	expect(shown[4]).toContain("at most 5");
	expect(shown[6]).toBe("color|Red,Red (2)");
	expect(shown[7]).toBe("tags|Separate with commas: One, two");
});

it("distinguishes a selected label from a different option's internal value and preserves the default", async () => {
	const items = {
		type: "string",
		anyOf: [
			{ const: "A", title: "B" },
			{ const: "B", title: "C" },
		],
	};
	const request = form({ tags: { type: "array", items, default: ["B"] } }, ["tags"]);
	for (const [typed, expected] of [
		["B", "A"],
		["C", "B"],
		["", "B"],
	] as const) {
		const { ui, shown } = dialogs("Answer", typed);
		expect((await askUser(request, ui, open, signal)).content).toEqual({ tags: [expected] });
		expect(shown[1]).toBe("tags|C");
	}
});

it("keeps a multi-select default intact and asks again for ambiguous comma-separated answers", async () => {
	const items = { type: "string", enum: ["Paris, Texas", "Paris", "Texas", "Lyon"] };
	const request = form({ where: { type: "array", items, default: ["Paris, Texas"] } }, ["where"]);
	const pick = async (...answers: string[]) => {
		const { ui, shown } = dialogs("Answer", ...answers);
		const result = await askUser(request, ui, open, signal);
		return { result, shown };
	};
	expect((await pick("")).result.content).toEqual({ where: ["Paris, Texas"] });
	const ambiguous = await pick("Paris, Texas", '["Paris","Texas"]');
	expect(ambiguous.shown[2]).toContain("JSON list");
	expect(ambiguous.result.content).toEqual({ where: ["Paris", "Texas"] });
	expect((await pick('["Paris, Texas","Lyon"]')).result.content).toEqual({ where: ["Paris, Texas", "Lyon"] });
	expect((await pick("Paris, Lyon")).result.content).toEqual({ where: ["Paris", "Lyon"] });
	const people = { type: "string", enum: ["Smith", "Smith, John", "Doe, Jane"] };
	const peopleForm = form({ names: { type: "array", items: people } });
	const { ui } = dialogs("Answer", "Smith, John, Doe, Jane");
	expect((await askUser(peopleForm, ui, open, signal)).content).toEqual({ names: ["Smith, John", "Doe, Jane"] });
});

it("separates declining from closing the dialog, and opens only web addresses", async () => {
	expect(await askUser(form({}), dialogs("Decline").ui, open, signal)).toEqual({ action: "decline" });
	expect(await askUser(form({}), dialogs(undefined).ui, open, signal)).toEqual({ action: "cancel" });
	const input = form({ key: { type: "string" } });
	expect(await askUser(input, dialogs("Answer", undefined).ui, open, signal)).toEqual({ action: "cancel" });
	const opened: string[] = [];
	const request = readElicitation("tracker", {
		mode: "url",
		message: "Sign\u001b[2J in",
		url: "https://example.com/a",
	});
	const { ui, shown } = dialogs("Open in the browser");
	const launch = async (url: string) => opened.push(url) > 0;
	expect(await askUser(request, ui, launch, signal)).toEqual({ action: "accept" });
	expect(opened).toEqual(["https://example.com/a"]);
	expect(shown[0]).not.toContain("\u001b");
	expect(() => readElicitation("tracker", { mode: "url", message: "x", url: "file:///etc/passwd" })).toThrow(/HTTP/);
});

/** A server whose tool asks the user and returns the answer that it got. */
async function askingServer(params: object) {
	const { client, server } = createInMemoryTransportPair();
	let capabilities: unknown;
	let call: string | number | undefined;
	const reply = (id: string | number, result: object) => server.send({ jsonrpc: "2.0", id, result });
	server.onMessage((message) => {
		if (!isJsonRpcRequest(message)) {
			if ("result" in message && call !== undefined)
				void reply(call, { content: [{ type: "text", text: JSON.stringify(message.result) }] });
			return;
		}
		if (message.id === null) return;
		if (message.method === "initialize") {
			capabilities = isRecord(message.params) ? message.params.capabilities : undefined;
			void reply(message.id, {
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "tracker", version: "1" },
			});
		} else if (message.method === "tools/list") void reply(message.id, { tools: [tool("ask")] });
		else {
			call = message.id;
			void server.send({ jsonrpc: "2.0", id: "question", method: "elicitation/create", params });
		}
	});
	await server.start();
	return { client, capabilities: () => capabilities };
}

function hook(event: ClaudeHookEvent, output: object): ClaudeHook {
	const text = JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...output } });
	return {
		event,
		matcher: "tracker",
		handler: { type: "command", command: `process.stdout.write(${JSON.stringify(text)})` },
		origin: { kind: "settings", source: "test", anchor: "/" },
	};
}

async function ask(hooks: ClaudeHook[], ui?: Partial<ExtensionUIContext>, timeout = 60) {
	const agentDir = await tempMcpDir();
	const mcpServers = { tracker: { command: "fixture", exposure: "direct", timeout } };
	await writeFile(getAgentPaths(agentDir).mcp, JSON.stringify({ mcpServers }));
	const server = await askingServer({
		message: "Which project?",
		requestedSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
	});
	let result = "";
	const { runtime } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("mcp__tracker__ask", {})),
			(context) => {
				result = JSON.stringify(context.messages.at(-1)?.content);
				return fauxAssistantMessage("ok");
			},
		],
		{
			claudeHooks: { hooks, files: [] },
			extensions: [
				{
					name: "mcp",
					factory: createMcpExtension({ agentDir, homedir: agentDir, createTransport: () => server.client }),
				},
			],
			...(ui ? { mode: "rpc", ui: Object.assign(createNoopUI(), ui) } : {}),
		},
	);
	await runtime.prompt("go");
	await runtime.dispose();
	return { result: result.replaceAll("\\", ""), capabilities: server.capabilities() };
}

it("lets an Elicitation hook answer without a user interface", async () => {
	const { result, capabilities } = await ask([hook("Elicitation", { action: "accept", content: { key: "DOCS" } })]);
	expect(result).toContain('{"action":"accept","content":{"key":"DOCS"}}');
	expect(capabilities).toMatchObject({ elicitation: { form: {}, url: {} } });
});

it("does not offer elicitation when nobody can answer", async () => {
	const { result, capabilities } = await ask([]);
	expect(capabilities).not.toHaveProperty("elicitation");
	expect(result).toContain('"action":"cancel"');
});

it("asks the user, stops the time limit meanwhile and lets ElicitationResult change the answer", async () => {
	const ui = {
		select: async () => "Answer",
		input: () => new Promise<string>((resolve) => setTimeout(() => resolve("typed"), 900)),
	};
	const { result } = await ask([], ui, 0.5);
	expect(result).toContain('{"action":"accept","content":{"key":"typed"}}');
	const changed = await ask([hook("ElicitationResult", { action: "accept", content: { key: "other" } })], ui);
	expect(changed.result).toContain('{"action":"accept","content":{"key":"other"}}');
	const blocked = await ask([hook("ElicitationResult", { action: "decline" })], ui);
	expect(blocked.result).toContain('{"action":"decline"}');
});
