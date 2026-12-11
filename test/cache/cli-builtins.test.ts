import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getToolStateChanges } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { startupBuiltins } from "../../src/cli/builtins.ts";
import { createToolSearchExtension } from "../../src/codemode/index.ts";
import { defineTool, type ExtensionAPI } from "../../src/extensions/index.ts";
import { GOAL_TOOLS } from "../../src/goal/index.ts";
import type { ModelRuntime } from "../../src/models/index.ts";
import { PROBLEM_REPORT_TOOL } from "../../src/problem-report/index.ts";
import { fixture, required } from "../core/fixture.ts";
import { formatRow, frameTokens, totals } from "./metrics.ts";
import { simulatedSession } from "./session.ts";

/** The tools the CLI built-ins declare in print mode. */
const BUILTIN_TOOLS = [...GOAL_TOOLS, PROBLEM_REPORT_TOOL];

function bundled(cwd: string, models: ModelRuntime) {
	return startupBuiltins(
		{
			mode: "print",
			argv: [],
			args: parseArgs(["--no-mcp"]),
			agentDir: cwd,
			cwd,
			env: {},
			report: (error) => {
				throw new Error(error);
			},
		},
		models,
	);
}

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
	description: "Original probe",
	parameters: Type.Object({}),
	async execute() {
		return { content: [{ type: "text", text: "ok" }], details: undefined };
	},
});

it.each(["standalone tool search", "CLI built-ins"])(
	"skips unchanged declaration comparisons and journals loadout changes with %s",
	async (mode) => {
		let api: ExtensionAPI | undefined;
		const { runtime, faux, session, payloads } = await fixture([], {
			folding: false,
			activeTools: ["tool_search"],
			loadInlineExtensions: mode === "CLI built-ins" ? bundled : undefined,
			payload: true,
			extensions: [
				...(mode === "CLI built-ins" ? [] : [createToolSearchExtension()]),
				(pi) => {
					api = pi;
					pi.registerTool(probe);
					pi.registerTool({
						...probe,
						name: "deferred_probe",
						description: "Look up a deferred probe",
						exposure: "deferred",
					});
				},
			],
		});
		const prompt = async () => {
			faux.setResponses([fauxAssistantMessage("ok")]);
			await runtime.prompt("check declarations");
		};
		const unchangedPrompt = async () => {
			comparisons.mockClear();
			await prompt();
			expect(comparisons).toHaveBeenCalledTimes(0);
		};
		const lastPatch = () => session.getProjectionView().messages.findLast(({ role }) => role === "system");
		const sentTools = () => getCurrentTools(required(payloads.at(-1)));
		await prompt();
		const initial = lastPatch();
		expect(comparisons.mock.calls.length).toBeGreaterThan(0);
		await unchangedPrompt();
		faux.setResponses([fauxAssistantMessage(fauxToolCall("probe", {})), fauxAssistantMessage("done")]);
		const beforeCall = payloads.length;
		await runtime.prompt("call an unchanged tool");
		expect(payloads).toHaveLength(beforeCall + 2);
		expect(comparisons).toHaveBeenCalledTimes(0);
		expect(lastPatch()).toBe(initial);
		const beforeLoad = required(session.getLeafId());

		runtime.setActiveTools(["tool_search", ...(mode === "CLI built-ins" ? BUILTIN_TOOLS : [])]);
		await prompt();
		expect(lastPatch()).toMatchObject({ toolsRemoved: [{ name: "probe" }] });
		await unchangedPrompt();
		runtime.setActiveTools(["tool_search", ...(mode === "CLI built-ins" ? BUILTIN_TOOLS : []), "probe"]);
		await prompt();
		expect(lastPatch()).toMatchObject({ toolsAdded: [{ name: "probe", description: "Original probe" }] });

		await unchangedPrompt();
		required(api).registerTool({
			name: probe.name,
			label: probe.label,
			description: "New probe",
			parameters: Type.Object({ n: Type.Number() }),
			execute: probe.execute,
		});
		await prompt();
		expect(lastPatch()).toMatchObject({
			toolsRemoved: [{ name: "probe" }],
			toolsAdded: [{ name: "probe", description: "New probe", parameters: { required: ["n"] } }],
		});
		await unchangedPrompt();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "deferred_probe", limit: 1 })),
			fauxAssistantMessage("found"),
		]);
		await runtime.prompt("find the deferred tool");
		expect(lastPatch()).toMatchObject({ toolsAdded: [{ name: "deferred_probe" }] });
		expect(sentTools().map(({ name }) => name)).toContain("deferred_probe");
		await unchangedPrompt();

		await runtime.navigateTree(beforeLoad);
		await prompt();
		expect(lastPatch()).toMatchObject({
			toolsRemoved: [{ name: "probe" }],
			toolsAdded: [{ name: "probe", description: "New probe" }],
		});
		expect(sentTools().map(({ name }) => name)).toEqual([
			"tool_search",
			...(mode === "CLI built-ins" ? BUILTIN_TOOLS : []),
			"probe",
		]);
	},
);

it("journals changed hidden declarations in code mode only and keeps them out of the request", async () => {
	const { runtime, session, payloads } = await fixture(
		Array.from({ length: 3 }, () => fauxAssistantMessage("ok")),
		{
			activeTools: ["codemode"],
			folding: false,
			loadInlineExtensions: bundled,
			settings: { codemode: { mode: "only" } },
			payload: true,
			extensions: [(pi) => pi.registerTool(probe)],
		},
	);
	await runtime.prompt("warm");
	comparisons.mockClear();
	await runtime.prompt("unchanged");
	expect(comparisons).toHaveBeenCalledTimes(0);
	expect(session.getSystemState().tools.has("probe")).toBe(true);
	expect(getCurrentTools(required(payloads.at(-1))).map(({ name }) => name)).toEqual(["codemode", ...BUILTIN_TOOLS]);
	runtime.setActiveTools(["codemode", ...BUILTIN_TOOLS]);
	await runtime.prompt("remove the hidden declaration");
	const patch = session.getProjectionView().messages.findLast(({ role }) => role === "system");
	expect(patch).toMatchObject({ toolsRemoved: [{ name: "probe" }] });
	expect(session.getSystemState().tools.has("probe")).toBe(false);
	expect(getCurrentTools(required(payloads.at(-1))).map(({ name }) => name)).toEqual(["codemode", ...BUILTIN_TOOLS]);
});

it("adds only the goal declarations to the billed prefix and sends identical bytes through both request paths", async () => {
	const measure = async (withBuiltins: boolean) => {
		let api: ExtensionAPI | undefined;
		const { runtime, simulator, session, runner } = await simulatedSession({
			files: {},
			folding: false,
			activeTools: ["read"],
			appendSystemPrompt: ["Stable cached prefix. ".repeat(500)],
			loadInlineExtensions: withBuiltins ? bundled : undefined,
			extensions: [
				(pi) => {
					api = pi;
				},
			],
			persist: true,
			script: () => ({ text: "Stable reply. ".repeat(300) }),
		});
		const context = vi.spyOn(runner, "emitContext");
		for (let turn = 0; turn < 6; turn++) await runtime.prompt(`Turn ${turn}`);
		expect(context).not.toHaveBeenCalled();
		const result = totals(simulator.requests);
		if (withBuiltins) {
			const leaf = required(session.getLeafId());
			await runtime.prompt("Same request after the branch point");
			const fast = JSON.stringify(required(simulator.requests.at(-1)).body);
			await runtime.navigateTree(leaf);
			const remove = required(api).on("context_with_system", () => undefined);
			await runtime.prompt("Same request after the branch point");
			const transformed = JSON.stringify(required(simulator.requests.at(-1)).body);
			expect(context).toHaveBeenCalledTimes(1);
			expect(transformed).toBe(fast);
			remove();
		}
		expect(simulator.errors).toEqual([]);
		console.log(formatRow(withBuiltins ? "CLI built-ins" : "No built-ins", result));
		return { result, frame: frameTokens(required(simulator.requests[0])) };
	};
	const baseline = await measure(false);
	const builtins = await measure(true);
	const delta = builtins.frame - baseline.frame;
	console.log(`Goal declarations add ${delta} simulated tokens`);
	expect(delta).toBeGreaterThan(0);
	expect(builtins.result.write - baseline.result.write).toBe(delta);
	expect(builtins.result.read - baseline.result.read).toBe(delta * (builtins.result.requests - 1));
	expect(builtins.result.input).toBe(baseline.result.input);
});

it("repairs a malformed codemode call after it arrives and removes the handler when navigating away", async () => {
	const malformed = fauxToolCall("codemode", { code: 17, extra: true }, { id: "malformed_call" });
	const { runtime, runner, session, payloads } = await fixture(
		[
			fauxAssistantMessage("baseline"),
			fauxAssistantMessage(malformed),
			fauxAssistantMessage("recovered"),
			fauxAssistantMessage("clean branch"),
		],
		{
			payload: true,
			loadInlineExtensions: bundled,
		},
	);
	const context = vi.spyOn(runner, "emitContext");
	await runtime.prompt("Create a branch point");
	const leaf = required(session.getLeafId());
	await runtime.prompt("Try the malformed call");
	const malformedBranch = required(session.getLeafId());
	expect(context).toHaveBeenCalledTimes(1);
	const sent = required(payloads[2]);
	expect(sent).toContainEqual(
		expect.objectContaining({
			role: "assistant",
			content: [expect.objectContaining({ id: malformed.id, arguments: { code: "" } })],
		}),
	);
	expect(sent).toContainEqual(expect.objectContaining({ role: "toolResult", isError: true, toolCallId: malformed.id }));
	expect(session.getProjectionView().messages).toContainEqual(
		expect.objectContaining({
			role: "assistant",
			content: [malformed],
		}),
	);
	await runtime.navigateTree(leaf);
	expect(runner.hasHandlers("context_with_system")).toBe(false);
	await runtime.prompt("Use the clean branch");
	expect(context).toHaveBeenCalledTimes(1);
	await runtime.navigateTree(malformedBranch);
	expect(runner.hasHandlers("context_with_system")).toBe(true);
});

it.each([500, 2500])(
	"measures incremental CLI request cost after %i padded exchanges",
	async (exchanges) => {
		const results = [];
		for (const variant of ["no built-ins", "CLI built-ins", "context handler"]) {
			const { runtime, session, runner } = await fixture(
				Array.from({ length: 22 }, () => fauxAssistantMessage("ok")),
				{
					folding: false,
					loadInlineExtensions: variant === "no built-ins" ? undefined : bundled,
					extensions:
						variant === "context handler"
							? [
									(pi) => {
										pi.on("context_with_system", () => undefined);
									},
								]
							: undefined,
				},
			);
			const context = vi.spyOn(runner, "emitContext");
			await runtime.prompt("warm");
			for (let i = 0; i < exchanges; i++) {
				await session.appendMessage({ role: "user", content: "q".repeat(400), timestamp: Date.now() });
				await session.appendMessage(fauxAssistantMessage("x".repeat(400)));
			}
			await runtime.prompt("prime");
			const start = performance.now();
			for (let i = 0; i < 20; i++) await runtime.prompt(`p${i}`);
			results.push(`${variant} ${((performance.now() - start) / 20).toFixed(2)} ms`);
			expect(context).toHaveBeenCalledTimes(variant === "context handler" ? 22 : 0);
		}
		console.log(`Request cost with ${exchanges} exchanges: ${results.join(", ")}`);
	},
	120_000,
);

it("repairs a malformed codemode call already on the resumed branch", async () => {
	const malformed = fauxToolCall("codemode", { code: "return 1", extra: true }, { id: "historical_call" });
	const { runtime, runner, session, payloads } = await fixture(
		[fauxAssistantMessage(malformed), fauxAssistantMessage("original"), fauxAssistantMessage("resumed")],
		{ payload: true, persist: true, loadInlineExtensions: bundled },
	);
	await runtime.prompt("Record a malformed call");
	const file = required(session.getSessionFile());
	expect(runner.hasHandlers("context_with_system")).toBe(true);
	await runtime.newSession();
	await runtime.switchSession(file);
	await runtime.prompt("Resume the malformed branch");
	expect(payloads.at(-1)).toContainEqual(
		expect.objectContaining({
			role: "assistant",
			content: [expect.objectContaining({ id: malformed.id, arguments: { code: "return 1" } })],
		}),
	);
});
