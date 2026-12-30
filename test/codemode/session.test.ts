import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import codemode, { createCodemodeExtension, createToolSearchExtension } from "../../src/codemode/index.ts";
import { CODEMODE_STORE_ENTRY_TYPE, createCodemodeToolDefinition } from "../../src/codemode/tool.ts";
import { SettingsManager } from "../../src/config/index.ts";
import type { ExtensionAPI, ToolLoadout } from "../../src/extensions/index.ts";
import { fixture, required, text } from "../core/fixture.ts";

function call(code: string) {
	return fauxAssistantMessage(fauxToolCall("codemode", { code }));
}

function result(messages: Message[], name = "codemode") {
	const value = messages.findLast((message) => message.role === "toolResult" && message.toolName === name);
	if (value?.role !== "toolResult") throw new Error(`Missing ${name} result`);
	return value;
}

function requestTools(messages?: Message[]) {
	return getCurrentTools(required(messages));
}

it("registers both extension tools inactive until requested", async () => {
	const { runtime } = await fixture([], { extensions: [codemode, createToolSearchExtension()] });
	expect(runtime.getAllTools().map(({ name }) => name)).toEqual(expect.arrayContaining(["codemode", "tool_search"]));
	expect(runtime.getActiveTools()).not.toContain("codemode");
	expect(runtime.getActiveTools()).not.toContain("tool_search");
	runtime.setActiveTools(["codemode", "tool_search"]);
	expect(runtime.getActiveTools()).toEqual(["codemode", "tool_search"]);
});

it("runs nested read and bash in parallel, reports structured outcomes, and sends only the script output", async () => {
	const hooks: string[] = [];
	const code = `
		const [file, shell] = await Promise.all([
			tools.read({path: "content.txt"}),
			tools.bash({command: "console.log('private shell output'); process.exitCode = 3"}),
		]);
		return {matches: file.includes("private file output") && shell.output.includes("private shell output"), code: shell.exit_code};
	`;
	const { runtime, cwd, payloads } = await fixture([call(code), fauxAssistantMessage("done")], {
		activeTools: ["read", "bash", "codemode"],
		payload: true,
		extensions: [
			codemode,
			(pi) => {
				pi.on("tool_call", (event) => {
					if (event.parentToolCallId) hooks.push(event.toolCallId);
				});
			},
		],
	});
	await writeFile(join(cwd, "content.txt"), "private file output");
	await runtime.prompt("go");
	const messages = required(payloads[1]);
	const output = result(messages);
	expect(text(output)).toMatch(/\{"matches":true,"code":3\}$/);
	expect(messages.filter((message) => message.role === "toolResult")).toEqual([output]);
	expect(hooks).toEqual([`${output.toolCallId}/1`, `${output.toolCallId}/2`]);
});

it("validates nested calls, dispatches hooks, and uses replaced structured results", async () => {
	const { runtime, payloads } = await fixture(
		[
			call(`
			const good = await tools.stats({value: "x"});
			const bad = await Promise.allSettled([tools.stats({}), tools.stats({value: "deny"})]);
			return [good, ...bad.map(entry => entry.reason.message)];
		`),
			fauxAssistantMessage("done"),
		],
		{
			activeTools: ["codemode"],
			payload: true,
			extensions: [
				codemode,
				(pi) => {
					pi.registerTool({
						name: "stats",
						label: "Stats",
						description: "Sample stats",
						parameters: Type.Object({ value: Type.String() }),
						outputSchema: Type.Object({ count: Type.Number() }),
						async execute() {
							return { content: [{ type: "text", text: "raw" }], details: {}, structuredContent: { count: 1 } };
						},
					});
					pi.on("tool_call", (event) =>
						"value" in event.input && event.input.value === "deny"
							? { block: true, reason: "blocked by test" }
							: undefined,
					);
					pi.on("tool_result", (event) =>
						event.toolName === "stats" && !event.isError
							? { content: [{ type: "text", text: "replaced" }], structuredContent: { count: 2 } }
							: undefined,
					);
				},
			],
		},
	);
	await runtime.prompt("go");
	const output = text(result(required(payloads[1])));
	expect(output).toContain('{"count":2}');
	expect(output).toMatch(/Validation failed.*stats/);
	expect(output).toContain("blocked by test");
});

it("keeps declarations unchanged through late registrations and explicitly loads search matches", async () => {
	let register: ExtensionAPI["registerTool"] | undefined;
	const { runtime, payloads, faux } = await fixture([fauxAssistantMessage("first")], {
		activeTools: ["codemode", "tool_search"],
		payload: true,
		extensions: [
			codemode,
			createToolSearchExtension(),
			(pi) => {
				register = pi.registerTool;
			},
		],
	});
	await runtime.prompt("baseline");
	const tool = {
		name: "lookup_ticket",
		label: "Lookup",
		description: "Find a ticket",
		exposure: "codemode" as const,
		namespace: { name: "tickets", description: "Live server metadata" },
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "found" }], details: {} };
		},
	};
	required(register)(tool);
	required(register)({ ...tool, name: "late_public", exposure: "direct", namespace: undefined });
	required(register)({ ...tool, name: "find_case", exposure: "deferred", namespace: { name: "cases" } });
	faux.setResponses([
		call(
			'return [await tools.lookup_ticket({}), (await describeNamespace("tickets")).name, (await searchTools("ticket", { namespace: "tickets" }))[0].name, await api("tickets"), await tools.LOOKUP_TICKET({})]',
		),
		fauxAssistantMessage(fauxToolCall("tool_search", { query: "lookup_ticket", limit: 1 })),
		fauxAssistantMessage(fauxToolCall("lookup_ticket", {})),
		fauxAssistantMessage("done"),
	]);
	await runtime.prompt("search");
	const start = requestTools(payloads[0]);
	expect(requestTools(payloads[1])).toEqual(start);
	expect(requestTools(payloads[2])).toEqual(start);
	const scripted = text(result(required(payloads[2])));
	expect(scripted).toContain('["found","tickets","lookup_ticket",');
	// api() answers a namespace with the signatures of its tools, in compact TypeScript.
	expect(scripted).toContain("// Find a ticket\\ntools.lookup_ticket(args: {}): Promise<string>;");
	// A member written in another case calls the one tool it names.
	expect(scripted).toMatch(/,"found"\]$/);
	expect(requestTools(payloads[3]).filter(({ name }) => name !== "lookup_ticket")).toEqual(start);
	expect(text(result(required(payloads[4]), "lookup_ticket"))).toBe("found");

	required(register)({ ...tool, exposure: "hidden" });
	faux.setResponses([fauxAssistantMessage(fauxToolCall("lookup_ticket", {})), fauxAssistantMessage("done")]);
	await runtime.prompt("try withdrawn");
	expect(requestTools(payloads[5])).toEqual(requestTools(payloads[3]));
	expect(result(required(payloads[6]), "lookup_ticket").isError).toBe(true);
});

it("gates guessed direct calls in only mode and keeps bytes stable when a hidden tool is deactivated", async () => {
	let disable: (() => void) | undefined;
	const { runtime, payloads, faux } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("probe", {})),
			call("return await tools.probe({})"),
			fauxAssistantMessage("done"),
		],
		{
			settings: { codemode: { mode: "only" }, defaultTools: ["codemode"] },
			payload: true,
			extensions: [
				codemode,
				(pi) => {
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Direct probe",
						parameters: Type.Object({}),
						async execute() {
							return { content: [{ type: "text", text: "nested only" }], details: {} };
						},
					});
					disable = () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "probe"));
				},
			],
		},
	);
	await runtime.prompt("try probe");
	const initial = required(payloads[0])[0];
	expect(requestTools(payloads[0]).map(({ name }) => name)).toEqual(["codemode"]);
	// Requests leave out the direct tool's declaration; the `codemode` section declares it for scripts.
	expect(requestTools(payloads[0])[0]?.description).not.toContain("probe");
	expect(JSON.stringify(initial)).toContain("### `probe`");
	expect(result(required(payloads[1]), "probe").isError).toBe(true);
	expect(text(result(required(payloads[2])))).toContain("nested only");
	required(disable)();
	faux.setResponses([call("return ALL_TOOLS"), fauxAssistantMessage("done")]);
	await runtime.prompt("verify deactivation");
	expect(required(payloads[3])[0]).toEqual(initial);
	expect(text(result(required(payloads[4])))).not.toContain("probe");
});

it("keeps invalid codemode arguments from poisoning the next provider request", async () => {
	const { runtime, payloads, session } = await fixture(
		[fauxAssistantMessage(fauxToolCall("codemode", { "": "" })), call("return 42"), fauxAssistantMessage("done")],
		{ activeTools: ["codemode"], extensions: [codemode], payload: true },
	);
	await runtime.prompt("try an invalid call and recover");
	const messages = required(payloads[1]);
	const malformed = messages.find((item) => item.role === "assistant");
	expect(malformed?.content).toContainEqual(expect.objectContaining({ type: "toolCall", arguments: { code: "" } }));
	expect(text(result(messages))).toMatch(/code.*(missing|required)/i);
	expect(text(result(required(payloads[2])))).toMatch(/42$/);
	const journaled = session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant");
	expect(journaled).toMatchObject({ message: { content: [expect.objectContaining({ arguments: { "": "" } })] } });
});

it("persists store changes and discards failed writes without rescanning the branch for each script", async () => {
	let branchReads = 0;
	const { runtime, payloads, session } = await fixture(
		[
			call('store("x", 3); return load("x")'),
			call('store("x", 4); text(load("x")); throw new Error("stop")'),
			call('text(load("x")); store("x", undefined);'),
			call('return load("x") === undefined'),
			fauxAssistantMessage("done"),
		],
		{
			activeTools: ["codemode"],
			payload: true,
			extensions: [
				codemode,
				(pi) => {
					pi.on("session_start", (event, { sessionManager }) => {
						const getBranch = sessionManager.getBranch.bind(sessionManager);
						vi.spyOn(sessionManager, "getBranch").mockImplementation(() => {
							if (new Error().stack?.includes("executeCodemode")) branchReads++;
							return getBranch();
						});
					});
				},
			],
		},
	);
	await runtime.prompt("store");
	expect(branchReads).toBe(0);
	expect(text(result(required(payloads[1])))).toMatch(/3$/);
	expect(text(result(required(payloads[2])))).toMatch(/4[\s\S]*Script error:[\s\S]*stop/);
	expect(text(result(required(payloads[3])))).toMatch(/3$/);
	expect(text(result(required(payloads[4])))).toMatch(/true$/);
	expect(
		session.getBranch().filter((entry) => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE),
	).toHaveLength(2);
});

it("marks text items, places console output last, and spills output that exceeds the budget", async () => {
	const { runtime, payloads } = await fixture(
		[
			call('text("one"); console.info("log"); text({"two":2}); return "three"'),
			call('// @options: {"max_output_tokens": 3}\nreturn "BEFORE" + "x".repeat(100) + "AFTER"'),
			fauxAssistantMessage("done"),
		],
		{ activeTools: ["codemode"], extensions: [codemode], payload: true },
	);
	await runtime.prompt("go");
	const formatted = text(result(required(payloads[1])));
	expect(formatted).toMatch(
		/==> text 1\/3 <==\none[\s\S]*==> text 2\/3 <==\n\{"two":2\}[\s\S]*==> text 3\/3 <==\nthree[\s\S]*<console_output>\nlog\n<\/console_output>/,
	);
	const clipped = text(result(required(payloads[2])));
	const saved = required(/\[Full output: (.+?) \(read with offset\/limit\)\]/.exec(clipped)?.[1]);
	try {
		expect(clipped).toMatch(/BEFORE…\d+ tokens truncated…xAFTER/);
		expect(await readFile(saved, "utf8")).toBe(`BEFORE${"x".repeat(100)}AFTER`);
	} finally {
		await rm(saved, { force: true });
	}
});

it("lists script tools in the codemode section within the inline budget and makes omitted guidelines discoverable", async () => {
	const prompts: string[] = [];
	const { runtime, payloads } = await fixture(
		[call('return await describeTool("sample")'), fauxAssistantMessage("done")],
		{
			activeTools: ["codemode"],
			payload: true,
			settings: { codemode: { inlineBudget: 0 } },
			extensions: [
				createCodemodeExtension({ models: false }),
				(pi) => {
					pi.on("tool_call", (_event, ctx) => {
						prompts.push(ctx.getSystemPrompt());
					});
					pi.registerTool({
						name: "sample",
						label: "Sample",
						description: "Sample",
						exposure: "codemode",
						promptGuidelines: ["Use the sample for diagnostics."],
						parameters: Type.Object({}),
						async execute() {
							return { content: [], details: {} };
						},
					});
				},
			],
		},
	);
	await runtime.prompt("go");
	expect(requestTools(payloads[0])[0]?.description).toContain("`return await api(...)`");
	expect(requestTools(payloads[0])[0]?.description).not.toMatch(/sample|`models`/);
	expect(prompts[0]).toContain("<codemode>\nTools scripts can call: sample\n</codemode>");
	expect(text(result(required(payloads[1])))).toContain("Use the sample for diagnostics.");
});

it("cancels an unawaited nested tool and waits for its cleanup before settling", async () => {
	const closed = vi.fn();
	const { runtime, payloads } = await fixture(
		[call('tools.wait({}); return "finished"'), fauxAssistantMessage("done")],
		{
			activeTools: ["codemode"],
			payload: true,
			extensions: [
				codemode,
				(pi) => {
					pi.registerTool({
						name: "wait",
						label: "Wait",
						description: "Wait for abort",
						exposure: "codemode",
						parameters: Type.Object({}),
						async execute(...[, , signal]) {
							if (!signal) throw new Error("Missing signal");
							await new Promise<void>((resolve) => {
								if (signal.aborted) resolve();
								else signal.addEventListener("abort", () => resolve(), { once: true });
							});
							closed();
							return { content: [], details: {} };
						},
					});
				},
			],
		},
	);
	await runtime.prompt("go");
	expect(text(result(required(payloads[1])))).toMatch(/finished$/);
	expect(closed).toHaveBeenCalledTimes(1);
});

it("lets a script declare local variables named tools and console", async () => {
	const { runtime, payloads } = await fixture(
		[
			call('const tools = await searchTools("read"); const console = 3; return tools.length + console;'),
			fauxAssistantMessage("done"),
		],
		{ activeTools: ["read", "codemode"], extensions: [codemode], payload: true },
	);
	await runtime.prompt("shadow globals");
	expect(text(result(required(payloads[1])))).toMatch(/4$/);
});

it("restores store values and tool search selections on their branch", async () => {
	const { runtime, payloads, faux, session } = await fixture(
		[
			call('store("branch", "first")'),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "branch_tool" })),
			fauxAssistantMessage("first branch"),
		],
		{
			activeTools: ["codemode", "tool_search"],
			payload: true,
			extensions: [
				codemode,
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool({
						name: "branch_tool",
						label: "Branch tool",
						description: "Branch tool",
						exposure: "deferred",
						parameters: Type.Object({}),
						async execute() {
							return { content: [], details: {} };
						},
					});
				},
			],
		},
	);
	await runtime.prompt("first path");
	const firstLeaf = required(session.getLeafId());
	const firstUser = required(
		session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user"),
	);
	expect(runtime.getActiveTools()).toContain("branch_tool");
	await runtime.navigateTree(firstUser.id);
	await vi.waitFor(() => expect(runtime.getActiveTools()).not.toContain("branch_tool"));
	faux.setResponses([call('return load("branch") === undefined'), fauxAssistantMessage("second branch")]);
	await runtime.prompt("second path");
	expect(text(result(required(payloads[4])))).toMatch(/true$/);
	await runtime.navigateTree(firstLeaf);
	await vi.waitFor(() => expect(runtime.getActiveTools()).toContain("branch_tool"));
	faux.setResponses([call('return load("branch")'), fauxAssistantMessage("done")]);
	await runtime.prompt("first path again");
	expect(text(result(required(payloads[6])))).toMatch(/first$/);
});

it("rejects misplaced options before running the script and continues with later valid input", async () => {
	const { runtime, payloads } = await fixture(
		[
			call('text("must not run");\n// @options: {"timeout_ms": 50}'),
			call("return 'ready'"),
			fauxAssistantMessage("done"),
		],
		{ activeTools: ["codemode"], extensions: [codemode], payload: true },
	);
	await runtime.prompt("go");
	expect(result(required(payloads[1])).isError).toBe(true);
	expect(text(result(required(payloads[1])))).toContain("must be the first line");
	expect(text(result(required(payloads[1])))).not.toContain("must not run");
	expect(text(result(required(payloads[2])))).toMatch(/ready$/);
});

it("accounts for nested tool usage on the outer code mode result", async () => {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 };
	const { runtime, payloads } = await fixture(
		[call("await tools.meter({}); return await tools.meter({})"), fauxAssistantMessage("done")],
		{
			activeTools: ["codemode"],
			payload: true,
			extensions: [
				codemode,
				(pi) =>
					pi.registerTool({
						name: "meter",
						label: "Meter",
						description: "Reports usage",
						exposure: "codemode",
						parameters: Type.Object({}),
						async execute() {
							return {
								content: [{ type: "text", text: "measured" }],
								details: {},
								usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost },
							};
						},
					}),
			],
		},
	);
	await runtime.prompt("go");
	expect(result(required(payloads[1])).usage).toMatchObject({
		input: 4,
		output: 2,
		totalTokens: 6,
		cost: { total: 0.002 },
	});
});

it("summarizes declared structured unions and follows local schema references", async () => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("done")], {
		activeTools: ["codemode"],
		payload: true,
		extensions: [
			codemode,
			(pi) =>
				pi.registerTool({
					name: "variant",
					label: "Variant",
					description: "Read a variant",
					parameters: Type.Object({}),
					outputSchema: {
						oneOf: [{ $ref: "#/$defs/started" }, { $ref: "#/$defs/stopped" }],
						$defs: {
							started: {
								type: "object",
								properties: { action: { const: "start" }, id: { type: "string" } },
								required: ["action", "id"],
							},
							stopped: {
								type: "object",
								properties: { action: { const: "stop" }, note: { type: "string" } },
								required: ["action"],
							},
						},
					},
					async execute() {
						return { content: [], details: {} };
					},
				}),
		],
	});
	await runtime.prompt("go");
	expect(requestTools(payloads[0]).find(({ name }) => name === "variant")?.description).toContain(
		'resolves to `{ action: "start", id } | { action: "stop", note? }`.',
	);
});

it("keeps context_fold available to the model in only mode and excludes it from scripts", async () => {
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("context_fold", { action: "status" })),
			call('return await tools.context_fold({ action: "status" })'),
			fauxAssistantMessage("done"),
		],
		{
			activeTools: ["read", "codemode", "context_fold"],
			settings: { codemode: { mode: "only" }, contextFolding: true },
			payload: true,
			extensions: [codemode],
		},
	);
	await runtime.prompt("check folding");
	expect(requestTools(payloads[0]).map(({ name }) => name)).toEqual(["context_fold", "codemode"]);
	expect(result(required(payloads[1]), "context_fold").isError).toBe(false);
	const scripted = result(required(payloads[2]));
	expect(scripted.isError).toBe(true);
	expect(text(scripted)).toContain("tools.context_fold does not exist");
});

it("prepares the same declarations with implicit code mode defaults and resolved settings", () => {
	const settings = SettingsManager.inMemory().getCodemodeSettings();
	expect(settings).toEqual(SettingsManager.codemodeDefaults);
	const tools = ["direct", "text", "short"].map((name) => ({
		name,
		label: name,
		description: "Reports a value.",
		parameters: Type.Object({}),
		...(name === "text" ? {} : { outputSchema: Type.Object({ value: Type.String() }) }),
		async execute() {
			return { content: [], details: {} };
		},
	}));
	const loadout: ToolLoadout = {
		declared: tools.slice(0, 2),
		callable: tools,
		registered: tools,
		getExposure: (name) => (name === "direct" ? "direct" : "codemode"),
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	};
	const implicit = createCodemodeToolDefinition().prepareLoadout?.(loadout);
	const configured = createCodemodeToolDefinition({ getMode: () => settings.mode }).prepareLoadout?.(loadout);
	expect(implicit).toEqual(configured);
	expect(implicit?.descriptions?.direct).toContain("Codemode: `tools.direct(args)` resolves to");
	// A tool that resolves to its text keeps its description: the codemode description says text is the default.
	expect(implicit?.descriptions).not.toHaveProperty("text");
	// The codemode description no longer changes with the loadout.
	expect(implicit?.descriptions).not.toHaveProperty("codemode");
});

it("never loads a tool whose parameter names providers reject through tool_search", async () => {
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "vector search", limit: 5 })),
			fauxAssistantMessage("done"),
		],
		{
			activeTools: ["tool_search"],
			payload: true,
			extensions: [
				createToolSearchExtension(),
				(pi) => {
					const execute = async () => ({ content: [], details: {} });
					pi.registerTool({
						name: "vector_search",
						label: "Vector search",
						description: "Vector search over documents",
						exposure: "deferred",
						parameters: Type.Object({ $vectorSearch: Type.String() }),
						execute,
					});
					pi.registerTool({
						name: "text_search",
						label: "Text search",
						description: "Text search over documents, a vector search fallback",
						exposure: "deferred",
						parameters: Type.Object({ query: Type.String() }),
						execute,
					});
				},
			],
		},
	);
	await runtime.prompt("find the search tools");
	expect(requestTools(payloads[1]).map(({ name }) => name)).toEqual(["tool_search", "text_search"]);
});

it("starts a script before pending tools arrive, then discovers and invokes the late tool through the live catalog", async () => {
	const ready = Promise.withResolvers<void>();
	const replaced = Promise.withResolvers<void>();
	const { runtime, payloads } = await fixture(
		[
			call(
				'const before=await api({query:"search"}); await tools.unlock({}); return [before, await api("docs"), await tools.DOCS.Search({})];',
			),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			activeTools: ["codemode", "unlock"],
			extensions: [
				codemode,
				(pi) => {
					pi.registerPendingNamespace({ name: "docs" }, replaced.promise);
					pi.registerPendingNamespace({ name: "docs" }, ready.promise);
					replaced.resolve();
					pi.registerTool({
						name: "unlock",
						label: "unlock",
						description: "unlock",
						parameters: Type.Object({}),
						async execute() {
							expect(pi.getPendingNamespaces().map((n) => n.namespace.name)).toEqual(["docs"]);
							pi.registerTool({
								name: "docs__search",
								label: "search",
								description: "Late search tool",
								namespace: { name: "docs" },
								exposure: "codemode",
								parameters: Type.Object({}),
								async execute() {
									return { content: [{ type: "text", text: "late result" }], details: {} };
								},
							});
							ready.resolve();
							return { content: [], details: {} };
						},
					});
				},
			],
		},
	);
	try {
		await runtime.prompt("search");
		const answer = text(result(required(payloads.at(-1))));
		expect(answer).toContain("connecting");
		expect(answer).toContain("Late search tool");
		expect(answer).toContain("late result");
	} finally {
		ready.resolve();
	}
});

it("reports why a pending namespace failed without exposing a hidden tool", async () => {
	const ready = Promise.withResolvers<void>();
	const { runtime, payloads } = await fixture(
		[call("await tools.unlock({});return await tools.docs.search({})"), fauxAssistantMessage("done")],
		{
			payload: true,
			activeTools: ["codemode", "unlock"],
			extensions: [
				codemode,
				(pi) => {
					pi.registerPendingNamespace({ name: "docs" }, ready.promise);
					pi.registerTool({
						name: "unlock",
						label: "unlock",
						description: "unlock",
						parameters: Type.Object({}),
						async execute() {
							ready.reject(new Error("fixture unavailable"));
							return { content: [], details: {} };
						},
					});
					pi.registerTool({
						name: "docs__search",
						label: "search",
						description: "search",
						exposure: "hidden",
						parameters: Type.Object({}),
						async execute() {
							throw new Error("hidden execution");
						},
					});
				},
			],
		},
	);
	await runtime.prompt("search");
	const answer = text(result(required(payloads.at(-1))));
	expect(answer).toContain("docs failed to connect: fixture unavailable");
	expect(answer).not.toContain("hidden execution");
});

it("explains direct calls of script-only tools and keeps ordinary missing-tool errors", async () => {
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage([fauxToolCall("docs__search", {}), fauxToolCall("unknown", {})]),
			fauxAssistantMessage("done"),
		],
		{
			payload: true,
			activeTools: ["codemode"],
			extensions: [
				codemode,
				(pi) => {
					pi.registerTool({
						name: "docs__search",
						label: "search",
						description: "search",
						parameters: Type.Object({}),
						exposure: "codemode",
						async execute() {
							throw new Error("unexpected direct execution");
						},
					});
				},
			],
		},
	);
	await runtime.prompt("search");
	const messages = required(payloads.at(-1));
	expect(text(result(messages, "docs__search"))).toContain("await tools.docs__search(args)");
	expect(text(result(messages, "unknown"))).toContain("Tool unknown not found");
});
