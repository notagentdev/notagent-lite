import { readFile, stat } from "node:fs/promises";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxThinking,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { startupBuiltins } from "../../src/cli/builtins.ts";
import { createNoopUI, type ExtensionFactory } from "../../src/extensions/index.ts";
import { goalIndicator } from "../../src/goal/display.ts";
import { goalTokenUsage } from "../../src/goal/index.ts";
import { fillGoalTemplate, goalMessage } from "../../src/goal/messages.ts";
import { GOAL_ENTRY, type GoalEntry, goalJournalEntry, newGoal, readGoal } from "../../src/goal/state.ts";
import { deferred, fixture, required, text } from "../core/fixture.ts";

function goalFixture(responses: FauxResponseStep[] = [], options: Parameters<typeof fixture>[1] = {}) {
	return fixture(responses, {
		mode: "rpc",
		payload: true,
		folding: false,
		...options,
		loadInlineExtensions: (cwd, models) =>
			startupBuiltins(
				{
					mode: "rpc",
					args: parseArgs([]),
					argv: [],
					cwd,
					agentDir: cwd,
					env: {},
					report: (error) => {
						throw new Error(error);
					},
				},
				models,
			),
	});
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
	fauxAssistantMessage(fauxToolCall(name, args));
it("counts fresh input, cache writes and output only", () => {
	const usage = { input: 2, output: 3, cacheRead: 1000, cacheWrite: 4, totalTokens: 1009 };
	expect(goalTokenUsage(usage)).toBe(9);
});

it("continues multiple runs through to completion with permanent tool declarations and accrued usage", async () => {
	const { runtime, session, payloads } = await goalFixture([
		fauxAssistantMessage("First result"),
		fauxAssistantMessage("More work"),
		fauxAssistantMessage(fauxToolCall("update_goal", { status: "complete" })),
		fauxAssistantMessage("Finished"),
	]);
	await runtime.prompt("/goal Finish <this> & that");
	await runtime.waitForIdle();
	const goal = readGoal(session.getBranch())?.goal;
	expect(goal).toMatchObject({ status: "complete", objective: "Finish <this> & that", tokensUsed: expect.any(Number) });
	expect(payloads).toHaveLength(4);
	for (const messages of payloads) {
		expect(getCurrentTools(messages).map(({ name }) => name)).toEqual(
			expect.arrayContaining(["get_goal", "create_goal", "update_goal"]),
		);
	}
	expect(payloads[0]?.map(text).join("\n")).toContain(
		"<goal_objective>\nFinish &lt;this&gt; &amp; that\n</goal_objective>",
	);
	expect(
		session.getBranch().filter((e) => e.type === "custom_message" && e.customType === "goal:continued"),
	).toHaveLength(3);
});

it("forks and navigates to the goal on the selected branch without starting a run", async () => {
	const { runtime, session, payloads } = await goalFixture([], { persist: true });
	const goal = newGoal("Journaled goal");
	await session.appendCustomEntry(GOAL_ENTRY, goalJournalEntry(goal));
	await session.appendMessage({ role: "user", content: "Branch here", timestamp: Date.now() });
	const entry = required(session.getLeafId());
	await session.appendCustomEntry(
		GOAL_ENTRY,
		goalJournalEntry({ ...goal, goal: { ...goal.goal, status: "paused" } }, goal),
	);
	expect((await runtime.fork(entry)).cancelled).toBe(false);
	expect(readGoal(runtime.sessionManager.getBranch())?.goal).toMatchObject({
		objective: "Journaled goal",
		status: "active",
	});
	expect(payloads).toHaveLength(0);
});

it("waits for the user after restoring an active goal, then continues", async () => {
	const { runtime, session, payloads, faux } = await goalFixture([], { persist: true });
	await session.appendCustomEntry(GOAL_ENTRY, goalJournalEntry(newGoal("Restored goal")));
	await session.appendMessage({ role: "user", content: "Prior input", timestamp: Date.now() });
	await session.appendMessage(fauxAssistantMessage("Prior answer"));
	const file = required(session.getSessionFile());
	await runtime.newSession();
	await runtime.switchSession(file);
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(0);
	faux.setResponses([
		fauxAssistantMessage("Manual start"),
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Done"),
	]);
	await runtime.prompt("Continue after reopening");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(3);
	expect(text(payloads[0]?.at(-1))).toBe("Continue after reopening");
	expect(readGoal(runtime.sessionManager.getBranch())?.goal.status).toBe("complete");
});

it("pauses an interrupted run and leaves the account and goal available", async () => {
	const began = deferred();
	const probe: ExtensionFactory = (pi) => {
		pi.on("message_start", ({ message }) => {
			if (message.role === "assistant") began.resolve();
		});
	};
	const { runtime, session, payloads } = await goalFixture(
		[fauxAssistantMessage("Several words of output that take time".repeat(20))],
		{ tokensPerSecond: 50, extensions: [probe] },
	);
	await runtime.prompt("/goal Interrupted work");
	await began.promise;
	await runtime.abort();
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("paused"));
	const aborted = session.getBranch().find((e) => e.type === "message" && e.message.role === "assistant");
	if (aborted?.type !== "message" || aborted.message.role !== "assistant")
		throw new Error("Missing aborted assistant message");
	expect(aborted.message.stopReason).toBe("aborted");
	expect(goalTokenUsage(aborted.message.usage)).toBeGreaterThan(0);
	expect(readGoal(session.getBranch())?.goal.tokensUsed).toBe(goalTokenUsage(aborted.message.usage));
	expect(payloads).toHaveLength(1);
});

it("blocks after three consecutive automatic empty runs and resets the count after thinking", async () => {
	const empty = fauxAssistantMessage([]);
	const { runtime, session, payloads } = await goalFixture([
		empty,
		empty,
		fauxAssistantMessage(fauxThinking("Thinking")),
		empty,
		empty,
		empty,
	]);
	await runtime.prompt("/goal Empty work");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(6);
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
});

it("goes on while automatic runs without a tool call say something new", async () => {
	const { runtime, session } = await goalFixture([
		fauxAssistantMessage("Starting the text"),
		...["one", "two", "three", "four", "five", "six"].map((part) => fauxAssistantMessage(`Chapter ${part}`)),
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Done"),
	]);
	await runtime.prompt("/goal Write a story in the chat, one chapter per turn");
	await runtime.waitForIdle();
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("complete"));
});

it("blocks after three automatic runs in a row that repeat themselves, however often the goal is read", async () => {
	const talk = Array.from({ length: 12 }, () => fauxAssistantMessage("I cannot continue. I need your answer."));
	const { runtime, session, payloads } = await goalFixture([
		fauxAssistantMessage("Starting"),
		fauxAssistantMessage("Thinking about it"),
		call("task_list"),
		...talk.slice(0, 1),
		call("get_goal"),
		...talk,
	]);
	await runtime.prompt("/goal Work that needs an answer");
	await runtime.waitForIdle();
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
	expect(payloads.length).toBeLessThan(10);
});

it("continues across automatic runs that poll the same live job", async () => {
	const polls = Array.from({ length: 15 }, () => [call("task_list"), fauxAssistantMessage("Still running.")]).flat();
	const { runtime, session, payloads } = await goalFixture([
		...polls,
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Finished"),
	]);
	await runtime.prompt("/goal Wait for the job to finish");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(32);
	expect(readGoal(session.getBranch())?.goal.status).toBe("complete");
});

it("blocks a final provider error and can resume after it", async () => {
	const { runtime, session, faux, payloads } = await goalFixture(
		[fauxAssistantMessage([], { stopReason: "error", errorMessage: "Account limit" })],
		{ settings: { retry: { enabled: false } } },
	);
	await runtime.prompt("/goal Error case");
	await runtime.waitForIdle();
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
	expect(payloads).toHaveLength(1);
	faux.setResponses([call("update_goal", { status: "complete" }), fauxAssistantMessage("Done")]);
	await runtime.prompt("/goal resume");
	await runtime.waitForIdle();
	expect(readGoal(session.getBranch())?.goal.status).toBe("complete");
});

it("charges cache writes, crosses the budget boundary, and delivers one budget message before the next request", async () => {
	const { runtime, session, payloads } = await goalFixture([
		call("create_goal", { objective: "Budget <&>", token_budget: 9 }),
		fauxAssistantMessage(fauxToolCall("get_goal", {})),
		fauxAssistantMessage(fauxToolCall("update_goal", { status: "paused" })),
		fauxAssistantMessage("Budget summary"),
	]);
	await runtime.prompt("Set a budgeted goal");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(4);
	expect(readGoal(session.getBranch())?.goal).toMatchObject({
		status: "budget_limited",
		tokensUsed: expect.any(Number),
	});
	expect(payloads[2]?.map(text).join("\n")).toMatch(/Tokens used: \d+\n- Token budget: 9/);
	expect(session.getBranch().filter((e) => e.type === "custom_message" && e.customType === "goal:budget")).toHaveLength(
		1,
	);
});

it("admits an input submitted at settlement before any additional continuation", async () => {
	const { runtime, session, payloads } = await goalFixture([
		fauxAssistantMessage("First step"),
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Done"),
	]);
	let next: Promise<void> | undefined;
	const unsubscribe = runtime.subscribe((event) => {
		if (event.type === "agent_settled" && !next) next = runtime.prompt("Input at settlement");
	});
	await runtime.prompt("/goal Concurrent input");
	await runtime.waitForIdle();
	await next;
	unsubscribe();
	expect(payloads).toHaveLength(3);
	expect(text(payloads[1]?.at(-1))).toBe("Input at settlement");
	expect(
		session.getBranch().filter((e) => e.type === "custom_message" && e.customType === "goal:continued"),
	).toHaveLength(1);
});

it("keeps pending user steering ahead of automatic continuation", async () => {
	const admission = deferred();
	const seen = deferred();
	const gate: ExtensionFactory = (pi) => {
		pi.on("input", async ({ text }) => {
			if (text === "Queued input") {
				seen.resolve();
				await admission.promise;
			}
			return { action: "continue" };
		});
	};
	const { runtime, payloads } = await goalFixture(
		[fauxAssistantMessage("First step"), call("update_goal", { status: "complete" }), fauxAssistantMessage("Done")],
		{ extensions: [gate] },
	);
	let accepted: Promise<void> | undefined;
	const unsubscribe = runtime.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant" && !accepted)
			accepted = runtime.prompt("Queued input", { streamingBehavior: "steer" });
	});
	await runtime.prompt("/goal Pending input");
	await seen.promise;
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(1);
	admission.resolve();
	await accepted;
	await runtime.waitForIdle();
	unsubscribe();
	expect(payloads).toHaveLength(3);
	expect(text(payloads[1]?.at(-1))).toBe("Queued input");
});

it("shows, edits, confirms replacement, pauses, resumes and clears a file-backed objective", async () => {
	const longObjective = "A goal with detail. ".repeat(250);
	const notify = vi.fn();
	const setStatus = vi.fn();
	const select = vi.fn<ReturnType<typeof createNoopUI>["select"]>();
	const editor = vi.fn<ReturnType<typeof createNoopUI>["editor"]>();
	const release = deferred();
	const ui = createNoopUI();
	Object.assign(ui, { notify, setStatus, select, editor });
	const { runtime, session } = await goalFixture(
		[
			async () => {
				await release.promise;
				return fauxAssistantMessage("Finished after clear");
			},
		],
		{ ui },
	);
	await runtime.prompt("/goal");
	expect(notify).toHaveBeenLastCalledWith(
		"Usage: /goal [<objective>|clear|edit|pause|resume]\nNo goal is currently set.",
	);
	await runtime.prompt(`/goal ${longObjective}`);
	const file = required(readGoal(session.getBranch())?.file);
	expect(await readFile(file.path, "utf8")).toBe(longObjective.trim());
	await runtime.prompt("/goal PaUsE");
	expect(notify.mock.lastCall?.[0]).toMatch(/^Goal paused/);
	await runtime.prompt("/goal ReSuMe");
	expect(notify.mock.lastCall?.[0]).toMatch(/^Goal active/);
	editor.mockResolvedValue("Edited objective");
	await runtime.prompt("/goal EdIt");
	expect(editor.mock.lastCall?.[1]).toBe(longObjective.trim());
	expect(readGoal(session.getBranch())?.goal.objective).toBe("Edited objective");
	await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
	select.mockResolvedValueOnce("Cancel · Keep the current goal");
	await runtime.prompt("/goal Cancel this");
	expect(notify.mock.lastCall?.[0]).toContain("Edited objective");
	select.mockResolvedValueOnce("Replace current goal · Set the new objective and start it now");
	await runtime.prompt("/goal Replace this");
	expect(select.mock.lastCall?.[0]).toBe("Replace goal?");
	expect(notify.mock.lastCall?.[0]).toContain("Replace this");
	await runtime.prompt("/goal");
	expect(notify.mock.lastCall?.[0]).toContain("Commands: /goal edit, /goal pause, /goal clear");
	await runtime.prompt("/goal ClEaR");
	expect(notify).toHaveBeenLastCalledWith("Goal cleared");
	await runtime.prompt("/goal ClEaR");
	expect(notify).toHaveBeenLastCalledWith("No goal to clear\nThis thread does not currently have a goal.");
	release.resolve();
	await runtime.waitForIdle();
});

it("formats all footer states and fills message values in one layer of escaped runtime context", () => {
	const base = { ...newGoal("Special <&> {{ token_budget }}").goal, tokensUsed: 500, timeUsedSeconds: 91 };
	expect(goalIndicator(base)).toBe("Pursuing goal (1m)");
	expect(goalIndicator({ ...base, tokenBudget: 1000 })).toBe("Pursuing goal (500 / 1K)");
	expect(goalIndicator({ ...base, status: "paused" })).toBe("Goal paused (/goal resume)");
	expect(goalIndicator({ ...base, status: "blocked" })).toBe("Goal stalled (/goal resume)");
	expect(goalIndicator({ ...base, status: "budget_limited" })).toBe("Goal abandoned");
	expect(goalIndicator({ ...base, status: "budget_limited", tokenBudget: 1000 })).toBe("Goal unmet (500 / 1K tokens)");
	expect(goalIndicator({ ...base, status: "complete" })).toBe("Goal achieved (1m)");
	expect(goalIndicator({ ...base, status: "complete", tokenBudget: 1000 })).toBe("Goal achieved (500 tokens)");
	expect(goalMessage("edited", base).content).toContain(
		"<untrusted_objective>\nSpecial &lt;&amp;&gt; {{ token_budget }}\n</untrusted_objective>",
	);
	expect(goalMessage("edited", base).content).toContain("Tokens remaining: unknown");
	expect(goalMessage("continued", base).content).toContain("Tokens remaining: unbounded");
	expect(goalMessage("budget", { ...base, tokenBudget: 400 }).content).toContain(
		"Time spent pursuing goal: 91 seconds\n- Tokens used: 500\n- Token budget: 400",
	);
});

it("declares the Codex tool schemas and returns each model-facing outcome", async () => {
	const { runtime, payloads } = await goalFixture(
		[
			call("get_goal"),
			call("update_goal", { status: "complete" }),
			call("create_goal", { objective: " " }),
			call("create_goal", { objective: "x".repeat(4001) }),
			call("create_goal", { objective: "Do the work", token_budget: 0 }),
			call("create_goal", { objective: "  Do the work  ", token_budget: 30_000 }),
			call("create_goal", { objective: "Attempt replacement" }),
			call("update_goal", { status: "active" }),
			call("update_goal", { status: "blocked" }),
			call("get_goal"),
			call("update_goal", { status: "complete" }),
			call("create_goal", { objective: "Start a new goal" }),
			call("update_goal", { status: "paused" }),
			fauxAssistantMessage("Done"),
		],
		{ mode: "print" },
	);
	await runtime.prompt("Exercise all goal tools");
	const declarations = getCurrentTools(required(payloads[0])).filter(({ name }) => name.endsWith("_goal"));
	expect(declarations).toMatchInlineSnapshot(`
		[
		  {
		    "description": "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
		    "name": "get_goal",
		    "parameters": {
		      "additionalProperties": false,
		      "properties": {},
		      "required": [],
		      "type": "object",
		    },
		  },
		  {
		    "description": "Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks.
		Set token_budget only when an explicit token budget is requested. Fails if an unfinished goal exists; use update_goal only for status.",
		    "name": "create_goal",
		    "parameters": {
		      "additionalProperties": false,
		      "properties": {
		        "objective": {
		          "description": "Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.",
		          "type": "string",
		        },
		        "token_budget": {
		          "description": "Positive token budget for the new goal. Omit unless explicitly requested.",
		          "type": "integer",
		        },
		      },
		      "required": [
		        "objective",
		      ],
		      "type": "object",
		    },
		  },
		  {
		    "description": "Update the existing goal.
		Set status to \`paused\` only at the user's explicit request to pause this goal, never on your own initiative. Ask if unclear; a later resume revokes that request. Report the returned status and stop goal work. Budget limits take precedence over pausing.
		Set status to \`complete\` only when the objective has actually been achieved and no required work remains.
		Set status to \`blocked\` only when the same blocking condition has repeated for at least three consecutive goal turns, counting the original/user-triggered turn and any automatic continuations, and the agent cannot make meaningful progress without user input or an external-state change.
		If the user resumes a goal that was previously marked \`blocked\`, treat the resumed run as a fresh blocked audit. If the same blocking condition then repeats for at least three consecutive resumed goal turns, set status to \`blocked\` again.
		Once the blocked threshold is satisfied, do not keep reporting that you are still blocked while leaving the goal active; set status to \`blocked\`.
		Do not use \`blocked\` merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification.
		Do not mark a goal complete merely because its budget is nearly exhausted or because you are stopping work.
		You cannot use this tool to resume, budget-limit, or usage-limit a goal; those status changes are controlled by the user or system.
		When marking a budgeted goal achieved with status \`complete\`, report the final token usage from the tool result to the user.",
		    "name": "update_goal",
		    "parameters": {
		      "additionalProperties": false,
		      "properties": {
		        "status": {
		          "description": "Required. \`paused\` requires an explicit user request. Set to \`complete\` only when the objective is achieved and no required work remains. Set to \`blocked\` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse. After a previously blocked goal is resumed, the resumed run starts a fresh blocked audit.",
		          "enum": [
		            "complete",
		            "blocked",
		            "paused",
		          ],
		          "type": "string",
		        },
		      },
		      "required": [
		        "status",
		      ],
		      "type": "object",
		    },
		  },
		]
	`);
	const results = required(payloads.at(-1))
		.filter((message) => message.role === "toolResult")
		.map((message) => ({
			isError: message.isError,
			result: message.isError ? text(message) : JSON.parse(text(message)),
		}));
	expect(results).toEqual([
		{ isError: false, result: { goal: null, remainingTokens: null, completionBudgetReport: null } },
		{ isError: true, result: "cannot update goal because this thread has no goal" },
		{ isError: true, result: "goal objective must not be empty" },
		{ isError: true, result: "goal objective must be at most 4000 characters" },
		{ isError: true, result: "goal budgets must be positive when provided" },
		{
			isError: false,
			result: {
				goal: {
					id: expect.any(String),
					objective: "Do the work",
					status: "active",
					tokenBudget: 30_000,
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: expect.any(Number),
					updatedAt: expect.any(Number),
				},
				remainingTokens: 30_000,
				completionBudgetReport: null,
			},
		},
		{
			isError: true,
			result: "cannot create a new goal because this thread has an unfinished goal; complete the existing goal first",
		},
		{
			isError: true,
			result:
				"update_goal can only mark the existing goal complete, blocked, or paused at the user's explicit request; resume, budget-limited, and usage-limited status changes are controlled by the user or system",
		},
		{
			isError: false,
			result: {
				goal: expect.objectContaining({ status: "blocked" }),
				remainingTokens: expect.any(Number),
				completionBudgetReport: null,
			},
		},
		{
			isError: false,
			result: {
				goal: expect.objectContaining({ status: "blocked" }),
				remainingTokens: expect.any(Number),
				completionBudgetReport: null,
			},
		},
		{
			isError: false,
			result: {
				goal: expect.objectContaining({ status: "complete" }),
				remainingTokens: expect.any(Number),
				completionBudgetReport:
					"Goal achieved. Report final usage from this tool result's structured goal fields. If `goal.tokenBudget` is present, include token usage from `goal.tokensUsed` and `goal.tokenBudget`. If `goal.timeUsedSeconds` is greater than 0, summarize elapsed time in a concise, human-friendly form appropriate to the response language.",
			},
		},
		{
			isError: false,
			result: {
				goal: {
					id: expect.any(String),
					objective: "Start a new goal",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: expect.any(Number),
					updatedAt: expect.any(Number),
				},
				remainingTokens: null,
				completionBudgetReport: null,
			},
		},
		{
			isError: false,
			result: {
				goal: expect.objectContaining({ status: "paused" }),
				remainingTokens: null,
				completionBudgetReport: null,
			},
		},
	]);
});

it("blocks a provider quota diagnostic and allows the host to retry generic throttling", async () => {
	const quota = {
		...fauxAssistantMessage([], { stopReason: "error", errorMessage: "Request rejected" }),
		diagnostics: [
			{
				type: "pi_messages_response_failure",
				timestamp: 0,
				error: { code: "insufficient_quota", message: "Request rejected" },
			},
		],
	};
	const { runtime, session, faux, payloads } = await goalFixture([quota], {
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
	});
	await runtime.prompt("/goal Usage limit");
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
	expect(payloads).toHaveLength(1);
	const throttled = {
		...quota,
		errorMessage: "429 Too many requests",
		diagnostics: [
			{
				type: "pi_messages_response_failure",
				timestamp: 0,
				error: { code: "rate_limit_exceeded", message: "429 Too many requests" },
			},
		],
	};
	faux.setResponses([throttled, call("update_goal", { status: "complete" }), fauxAssistantMessage("Done")]);
	await runtime.prompt("/goal resume");
	await runtime.waitForIdle();
	expect(readGoal(session.getBranch())?.goal.status).toBe("complete");
	expect(payloads).toHaveLength(4);
	faux.setResponses([throttled, throttled]);
	await runtime.prompt("/goal Exhaust retries");
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
	expect(payloads).toHaveLength(6);
});

it("counts only the time while a running goal is active, including before a tool stops it", async () => {
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	try {
		const { runtime, session, faux } = await goalFixture();
		faux.setResponses([
			async () => {
				now += 2100;
				await runtime.prompt("/goal pause");
				now += 5000;
				await runtime.prompt("/goal resume");
				now += 1200;
				return call("update_goal", { status: "complete" });
			},
			() => {
				now += 7000;
				return fauxAssistantMessage("Done");
			},
		]);
		now += 10_000;
		await runtime.prompt("/goal Check elapsed time");
		await runtime.waitForIdle();
		now += 50_000;
		expect(readGoal(session.getBranch())?.goal).toMatchObject({ status: "complete", timeUsedSeconds: 3 });
	} finally {
		clock.mockRestore();
	}
});

it("drops the budget message when the run ends at the budget boundary", async () => {
	const { runtime, session, payloads } = await goalFixture([
		call("create_goal", { objective: "Use one token", token_budget: 1 }),
		fauxAssistantMessage("Next response reaches the budget"),
	]);
	await runtime.prompt("Use a small budget");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(2);
	expect(readGoal(session.getBranch())?.goal.status).toBe("budget_limited");
	expect(session.getBranch().some((e) => e.type === "custom_message" && e.customType === "goal:budget")).toBe(false);
});

it("sends the budget notice before a request that another extension adds at the settle boundary", async () => {
	const { runtime, session, payloads } = await goalFixture(
		[
			call("create_goal", { objective: "Use one token", token_budget: 1 }),
			fauxAssistantMessage("Budget now reached"),
			fauxAssistantMessage("Additional requested step"),
		],
		{
			extensions: [
				(pi) => {
					let added = false;
					pi.on("agent_before_settle", (event) => {
						if (event.outcome !== "completed" || added) return;
						added = true;
						return { continue: true };
					});
				},
			],
		},
	);
	await runtime.prompt("Use a small budget");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(3);
	expect(text(payloads[2]?.at(-1))).toContain("The active thread goal has reached its token budget.");
	expect(readGoal(session.getBranch())?.goal.status).toBe("budget_limited");
});

it.each([
	["blocked", "Resume goal · Mark it active and continue when idle"],
	["paused", "Leave paused · Keep it paused; use /goal resume later"],
] as const)("offers to resume a %s goal only when reopening it in the terminal", async (status, choice) => {
	const selection = Promise.withResolvers<string>();
	const ui = createNoopUI();
	const select = vi.fn(() => selection.promise);
	Object.assign(ui, { select });
	const { runtime, session, payloads } = await goalFixture(
		[call("update_goal", { status: "complete" }), fauxAssistantMessage("Done")],
		{ mode: "tui", persist: true, ui },
	);
	const stopped = newGoal("Restored stopped goal");
	stopped.goal.status = status;
	await session.appendCustomEntry(GOAL_ENTRY, goalJournalEntry(stopped));
	await session.appendMessage({ role: "user", content: "Prior input", timestamp: Date.now() });
	const path = required(session.getSessionFile());
	expect((await runtime.fork(required(session.getLeafId()))).cancelled).toBe(false);
	expect(select).not.toHaveBeenCalled();
	await runtime.newSession();
	expect(select).not.toHaveBeenCalled();
	await runtime.switchSession(path);
	expect(select).toHaveBeenCalledWith("Resume paused goal?", [
		"Resume goal · Mark it active and continue when idle",
		"Leave paused · Keep it paused; use /goal resume later",
	]);
	expect(payloads).toHaveLength(0);
	selection.resolve(choice);
	if (choice.startsWith("Resume")) {
		await vi.waitFor(() => expect(readGoal(runtime.sessionManager.getBranch())?.goal.status).toBe("complete"));
		// The tool marks the goal complete before the final provider request settles.
		await runtime.waitForIdle();
		expect(payloads).toHaveLength(2);
	} else {
		await runtime.waitForIdle();
		expect(readGoal(runtime.sessionManager.getBranch())?.goal.status).toBe("paused");
		expect(payloads).toHaveLength(0);
	}
});

it("recreates an old branch's long objective after the current goal removes its file", async () => {
	const original = "An objective on the earlier branch. ".repeat(130);
	const { runtime, session } = await goalFixture([
		call("update_goal", { status: "paused" }),
		fauxAssistantMessage("Keep this branch point"),
	]);
	await runtime.prompt(`/goal ${original}`);
	await runtime.waitForIdle();
	const leaf = required(session.getLeafId());
	const file = required(readGoal(session.getBranch())?.file);
	expect(readGoal(session.getBranch())?.goal.objective).toBe(
		`Read the goal objective file at ${file.path} before continuing.`,
	);
	await runtime.prompt("/goal clear");
	await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
	await runtime.navigateTree(leaf);
	expect(readGoal(session.getBranch())?.file).toEqual(file);
	await vi.waitFor(async () => expect(await readFile(file.path, "utf8")).toBe(original.trim()));
});

it("reoffers a continuation after a user shell finishes", async () => {
	const { runtime, payloads } = await goalFixture([
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Done"),
	]);
	const shell = runtime.executeBash("setTimeout(() => console.log('shell done'), 200)");
	await runtime.prompt("/goal Wait for the shell");
	expect(payloads).toHaveLength(0);
	await shell;
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(2);
});

it("cancels a pending continuation when the user pauses the goal during a shell", async () => {
	const { runtime, payloads } = await goalFixture();
	const shell = runtime.executeBash("setTimeout(() => console.log('shell done'), 200)");
	await runtime.prompt("/goal Wait for the shell");
	await runtime.prompt("/goal pause");
	await shell;
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(0);
});

it("starts a continuation after pending input admission handles the input without a run", async () => {
	const admission = deferred();
	const seen = deferred();
	const gate: ExtensionFactory = (pi) => {
		pi.on("input", async ({ text }) => {
			if (text !== "Handle this input") return { action: "continue" };
			seen.resolve();
			await admission.promise;
			return { action: "handled" };
		});
	};
	const { runtime, payloads } = await goalFixture(
		[fauxAssistantMessage("First step"), call("update_goal", { status: "complete" }), fauxAssistantMessage("Done")],
		{ extensions: [gate] },
	);
	let pending: Promise<void> | undefined;
	const stop = runtime.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant" && !pending)
			pending = runtime.prompt("Handle this input", { streamingBehavior: "steer" });
	});
	await runtime.prompt("/goal Finish after admission");
	await seen.promise;
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(1);
	admission.resolve();
	await pending;
	await runtime.waitForIdle();
	stop();
	expect(payloads).toHaveLength(3);
	expect(text(payloads[1]?.at(-1))).toContain("goal_objective");
});

it("does not send a budget notice when the crossing response calls update_goal", async () => {
	const { runtime, session, payloads } = await goalFixture([
		call("create_goal", { objective: "Spend one token", token_budget: 1 }),
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Finished at the limit"),
	]);
	await runtime.prompt("Finish at the limit");
	await runtime.waitForIdle();
	expect(readGoal(session.getBranch())?.goal.status).toBe("complete");
	expect(payloads).toHaveLength(3);
	expect(payloads[2]?.map(text).join("\n")).not.toContain("The active thread goal has reached its token budget.");
	expect(session.getBranch().some((e) => e.type === "custom_message" && e.customType === "goal:budget")).toBe(false);
});

it("marks a budget-limited goal blocked after a final provider error", async () => {
	const { runtime, session } = await goalFixture(
		[
			call("create_goal", { objective: "Spend one token", token_budget: 1 }),
			call("get_goal"),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "No service" }),
		],
		{ settings: { retry: { enabled: false } } },
	);
	await runtime.prompt("Run within the budget");
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
});

it("keeps agent_settled suppressed while queued input starts after a failed run", async () => {
	const release = deferred();
	const entering = deferred();
	const settles = vi.fn();
	const { runtime, session } = await goalFixture(
		[
			async () => {
				entering.resolve();
				await release.promise;
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "First run failed" });
			},
			call("update_goal", { status: "complete" }),
			fauxAssistantMessage("Queued run done"),
		],
		{
			settings: { retry: { enabled: false } },
			extensions: [
				(pi) => {
					pi.on("agent_settled", (event) => {
						settles(event);
					});
				},
			],
		},
	);
	await runtime.prompt("/goal Queue a recovery run");
	await entering.promise;
	await runtime.prompt("Recover using this input", { streamingBehavior: "followUp" });
	release.resolve();
	await runtime.waitForIdle();
	await vi.waitFor(() => expect(settles).toHaveBeenCalledTimes(1));
	expect(settles).toHaveBeenCalledWith({ type: "agent_settled", aborted: false, outcome: "completed" });
	expect(readGoal(session.getBranch())?.goal.status).toBe("complete");
});

it("reports command errors and lets an in-flight run finish after a pause", async () => {
	const notify = vi.fn();
	const ui = Object.assign(createNoopUI(), { notify, editor: async () => " " });
	const requested = deferred();
	const release = deferred();
	const { runtime, session, payloads } = await goalFixture(
		[
			async () => {
				requested.resolve();
				await release.promise;
				return fauxAssistantMessage("Finished the in-flight run");
			},
		],
		{ ui },
	);
	for (const command of ["pause", "resume"]) {
		await runtime.prompt(`/goal ${command}`);
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringMatching(/^Failed to update thread goal: .* no goal exists$/),
			"error",
		);
	}
	await runtime.prompt("/goal edit");
	expect(notify).toHaveBeenCalledWith("No goal is currently set.", "error");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Create a goal before editing it."));
	await runtime.prompt("/goal Finish one run");
	await requested.promise;
	try {
		await runtime.prompt("/goal edit");
		expect(notify).toHaveBeenLastCalledWith("Goal objective must not be empty.", "error");
		await runtime.prompt("/goal pause");
		expect(runtime.phase).toBe("running");
	} finally {
		release.resolve();
	}
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(1);
	expect(readGoal(session.getBranch())?.goal.status).toBe("paused");
});

it("resets the empty-run count on an active edit and skips notices for an unchanged objective", async () => {
	const empty = fauxAssistantMessage([]);
	const editor = vi.fn().mockResolvedValueOnce("New objective").mockResolvedValueOnce("New objective");
	const ui = Object.assign(createNoopUI(), { editor });
	const { runtime, session, faux, payloads } = await goalFixture([], { ui });
	faux.setResponses([
		empty,
		empty,
		async () => {
			await runtime.prompt("/goal edit");
			return empty;
		},
		async () => {
			await runtime.prompt("/goal edit");
			return empty;
		},
		empty,
		empty,
		empty,
	]);
	await runtime.prompt("/goal Original objective");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(7);
	expect(session.getBranch().filter((e) => e.type === "custom_message" && e.customType === "goal:edited")).toHaveLength(
		0,
	);
	await vi.waitFor(() => expect(readGoal(session.getBranch())?.goal.status).toBe("blocked"));
});

it("writes one small accounting entry after a run with many responses and restores the older objective", async () => {
	const objective = "x".repeat(4_000);
	const { runtime, session } = await goalFixture(
		[
			call("create_goal", { objective }),
			...Array.from({ length: 20 }, () => call("get_goal")),
			fauxAssistantMessage("Finished this run"),
		],
		{ mode: "print" },
	);
	await runtime.prompt("Run several requests");
	const entries = () => session.getBranch().filter((e) => e.type === "custom" && e.customType === GOAL_ENTRY);
	await vi.waitFor(() => expect(entries()).toHaveLength(2));
	const [creation, accounting] = entries();
	if (creation?.type !== "custom" || accounting?.type !== "custom") throw new Error("Missing goal journal entries");
	expect(creation.data).toMatchObject({ objective });
	expect(accounting.data).toEqual({
		id: expect.any(String),
		status: "active",
		tokensUsed: expect.any(Number),
		elapsedMs: expect.any(Number),
		updatedAt: expect.any(Number),
	});
	expect(JSON.stringify(accounting).length).toBeLessThan(350);
	expect(readGoal(session.getBranch())?.goal.objective).toBe(objective);
	const leaf = accounting.id;
	const current = required(readGoal(session.getBranch()));
	await session.appendCustomEntry(
		GOAL_ENTRY,
		goalJournalEntry(
			{
				...current,
				goal: { ...current.goal, objective: "A later objective" },
			},
			current,
		),
	);
	expect(readGoal(session.getBranch())?.goal.objective).toBe("A later objective");
	await runtime.navigateTree(leaf);
	expect(readGoal(session.getBranch())?.goal.objective).toBe(objective);
});

it("skips unchanged accounting entries and identifies a malformed journal entry", async () => {
	const { session } = await goalFixture();
	await session.appendCustomEntry("goal", { arbitrary: true });
	expect(readGoal(session.getBranch())).toBeUndefined();
	const goal: GoalEntry = newGoal("Valid");
	await session.appendCustomEntry(GOAL_ENTRY, goalJournalEntry(goal));
	const id = await session.appendCustomEntry(GOAL_ENTRY, { ...goalJournalEntry(goal, goal), tokensUsed: "bad" });
	expect(() => readGoal(session.getBranch())).toThrow(`Invalid goal journal entry ${id}`);
});

it("reports a missing model template value rather than showing it", () => {
	expect(() => fillGoalTemplate("Objective {{ objective }} and {{ toString }}", { objective: "example" })).toThrow(
		"Missing value for goal message field {{ toString }}",
	);
});

it("drops edits when the edited run ends and omits unchanged objectives before a later request", async () => {
	const ui = Object.assign(createNoopUI(), {
		editor: vi.fn().mockResolvedValueOnce("Revised objective").mockResolvedValueOnce("Revised objective"),
	});
	const { runtime, session, payloads, faux } = await goalFixture([], { ui });
	faux.setResponses([
		async () => {
			await runtime.prompt("/goal edit");
			await runtime.prompt("/goal pause");
			return fauxAssistantMessage("End this run");
		},
		call("update_goal", { status: "complete" }),
		fauxAssistantMessage("Done"),
	]);
	await runtime.prompt("/goal Initial objective");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(1);
	expect(readGoal(session.getBranch())?.goal.objective).toBe("Revised objective");
	faux.setResponses([
		async () => {
			await runtime.prompt("/goal edit");
			return call("update_goal", { status: "complete" });
		},
		fauxAssistantMessage("End the new run"),
	]);
	await runtime.prompt("/goal resume");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(3);
	expect(payloads.map((messages) => messages.map(text).join("\n")).join("\n")).not.toContain(
		"The active thread goal objective was edited by the user.",
	);
});

it("reports a failed append through the host and keeps the in-memory goal", async () => {
	const notify = vi.fn();
	const ui = Object.assign(createNoopUI(), { notify });
	const { runtime, session } = await goalFixture([], { ui });
	const shell = runtime.executeBash("setTimeout(() => console.log('shell done'), 200)");
	const failure = new Error("Journal write failed");
	vi.spyOn(session, "appendCustomEntry").mockRejectedValueOnce(failure);
	const error = deferred();
	const stop = runtime.subscribe((event) => {
		if (event.type === "observer_error" && event.error === failure) error.resolve();
	});
	await runtime.prompt("/goal Still in memory");
	await error.promise;
	await runtime.prompt("/goal");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Objective: Still in memory"));
	await runtime.prompt("/goal pause");
	await shell;
	stop();
});

it("does not repeat a journal entry when a stopped goal is paused again", async () => {
	const { runtime, session } = await goalFixture([
		call("update_goal", { status: "paused" }),
		fauxAssistantMessage("Paused"),
	]);
	await runtime.prompt("/goal Pause this work");
	await runtime.waitForIdle();
	const count = session.getBranch().filter((e) => e.type === "custom" && e.customType === GOAL_ENTRY).length;
	await runtime.prompt("/goal pause");
	await runtime.dispose();
	expect(session.getBranch().filter((e) => e.type === "custom" && e.customType === GOAL_ENTRY)).toHaveLength(count);
});

it("leaves a complete goal complete on pause, resume and later tool updates", async () => {
	const { runtime, session, payloads, faux } = await goalFixture();
	const goal = newGoal("Finished work");
	await session.appendCustomEntry(
		GOAL_ENTRY,
		goalJournalEntry({ ...goal, goal: { ...goal.goal, status: "complete" } }),
	);
	await runtime.reload();
	await runtime.prompt("/goal pause");
	await runtime.prompt("/goal resume");
	await runtime.waitForIdle();
	expect(payloads).toHaveLength(0);
	faux.setResponses([call("update_goal", { status: "blocked" }), fauxAssistantMessage("Done")]);
	await runtime.prompt("Something else");
	await runtime.waitForIdle();
	expect(text(payloads[1]?.at(-1))).toContain("already complete");
	expect(readGoal(runtime.sessionManager.getBranch())?.goal.status).toBe("complete");
});
