import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { RepeatBreaker, trailingCycle } from "../../src/agent/repeat-breaker.ts";
import { resolveExperimental } from "../../src/config/index.ts";
import { ReadHistory } from "../../src/core/read-history.ts";
import { fixture, required, text } from "../core/fixture.ts";

const architecture = await readFile(new URL("../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
const read = (path: string, id?: string) => fauxToolCall("read", { path }, id ? { id } : undefined);
const reply = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args));
const lastResult = (payload: Message[] | undefined) => text(payload?.findLast((m) => m.role === "toolResult"));

it("retains edit details, concise successes and intact errors", async () => {
	const edit = { path: "module", edits: [{ oldText: architecture, newText: "two" }] };
	const { runtime, payloads, session } = await fixture(
		[
			reply("write", { path: "module", content: architecture }),
			reply("edit", edit),
			reply("edit", edit),
			fauxAssistantMessage("Done"),
		],
		{ payload: true, settings: { experimental: { leanMutations: true } } },
	);
	await runtime.prompt("edit");
	expect(lastResult(payloads[1])).toBe("Wrote module");
	expect(lastResult(payloads[2])).toBe("Edited 1 block in module");
	expect(
		session
			.getEntries()
			.some(
				(e) =>
					e.type === "message" &&
					e.message.role === "toolResult" &&
					e.message.toolName === "edit" &&
					typeof e.message.details === "object" &&
					e.message.details &&
					"diff" in e.message.details,
			),
	).toBe(true);
	expect(payloads[3]?.at(-1)).toMatchObject({ role: "toolResult", isError: true });
});
it.each([true, false])("preserves built-in tool rules with compactPrompt %s", async (compactPrompt) => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("Done")], {
		payload: true,
		settings: { experimental: { compactPrompt } },
	});
	await runtime.prompt("inspect");
	const head = required(payloads[0]?.find((m) => m.role === "system"));
	const prompt = getSystemMessageText(head);
	expect(prompt).toContain("Use read to examine files");
	expect(prompt).toContain("Use write only for new files or complete rewrites");
	expect(prompt).not.toContain("Batch independent calls");
	expect(prompt.includes("Show file paths clearly")).toBe(true);
	expect(head.toolsAdded?.find((t) => t.name === "context_fold")?.description).toContain(
		"The original stays in the session and can be restored.",
	);
});
it("returns content again for a changed or newly visible read range", async () => {
	const content = architecture;
	const { cwd, runtime, payloads, faux, session } = await fixture(
		[fauxAssistantMessage(read("data", "original")), fauxAssistantMessage(read("data")), fauxAssistantMessage("Done")],
		{ payload: true, settings: { experimental: { unchangedReads: true } } },
	);
	await writeFile(join(cwd, "data"), content);
	await runtime.prompt("read twice");
	expect(lastResult(payloads[2])).toContain('earlier read {"path":"data","offset":1}');
	await writeFile(join(cwd, "data"), `${content}changed`);
	faux.appendResponses([fauxAssistantMessage(read("data")), fauxAssistantMessage("Done")]);
	await runtime.prompt("read again");
	expect(lastResult(payloads.at(-1))).toContain("changed");
	const first = required(session.getEntries().find((e) => e.type === "message" && e.message.role === "user"));
	await session.appendCompaction("retired all reads", session.getLeafId() ?? first.id, 9000);
	faux.appendResponses([fauxAssistantMessage(read("data")), fauxAssistantMessage("Done")]);
	await runtime.prompt("inspect after compaction");
	expect(lastResult(payloads.at(-1))).toContain("changed");
});

it("identifies an unchanged range by its visible read arguments across a model switch", async () => {
	const args = { path: "range with spaces", offset: 2, limit: 1 };
	const { cwd, runtime, models, payloads } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("read", args, { id: "call_1|fc_1" })),
			fauxAssistantMessage("Read"),
			reply("read", args),
			fauxAssistantMessage("Done"),
		],
		{
			models: [{ id: "first" }, { id: "second" }],
			payload: true,
			settings: { experimental: { unchangedReads: true } },
		},
	);
	const line = "x".repeat(17000);
	await writeFile(join(cwd, args.path), `skip\n${line}`);
	await runtime.prompt("Read the second line");
	await runtime.setModel(required(models.getModel("runtime-test", "second")));
	await runtime.prompt("Check the same line again");
	const visible = required(payloads.at(-1));
	expect(visible.some((m) => m.role === "toolResult" && text(m) === line)).toBe(true);
	expect(lastResult(visible)).toBe(
		`Unchanged file range. See earlier read ${JSON.stringify(args)} for the full result.`,
	);
});

it("keeps the full result when its path would make a longer pointer", () => {
	const history = new ReadHistory();
	const path = "x".repeat(architecture.length);
	for (const id of ["first", "second"]) {
		history.project(fauxAssistantMessage(read(path, id)));
		const result: Message = {
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			isError: false,
			timestamp: 0,
			content: [{ type: "text", text: architecture }],
		};
		expect(history.project(result)).toBe(result);
	}
});

it("reads folded evidence in full again when no earlier full result is visible", async () => {
	const raw = architecture;
	const { runtime, cwd, payloads, faux } = await fixture(
		[fauxAssistantMessage(read("data")), fauxAssistantMessage("Reviewed")],
		{ payload: true, settings: { experimental: { unchangedReads: true } } },
	);
	await writeFile(join(cwd, "data"), raw);
	await runtime.prompt("inspect");
	faux.appendResponses([
		reply("context_fold", { action: "fold", summary: "Read the file." }),
		fauxAssistantMessage(read("data")),
		fauxAssistantMessage("Done"),
	]);
	await runtime.prompt("fold then reinspect");
	expect(lastResult(payloads.at(-2))).toContain("Folded");
	expect(lastResult(payloads.at(-1))).toBe(raw);
});

it("sends complete reads to an application hook that may rewrite the final payload", async () => {
	const raw = architecture;
	const captured: string[] = [];
	const { cwd, runtime } = await fixture(
		[fauxAssistantMessage(read("data")), fauxAssistantMessage(read("data")), fauxAssistantMessage("done")],
		{
			payload: true,
			settings: { experimental: { unchangedReads: true } },
			streamOptions: {
				onPayload(payload) {
					if (payload && typeof payload === "object" && "messages" in payload && Array.isArray(payload.messages))
						captured.push(lastResult(payload.messages));
				},
			},
		},
	);
	await writeFile(join(cwd, "data"), raw);
	await runtime.prompt("inspect twice");
	expect(captured.slice(1)).toEqual([raw, raw]);
});

it("runs twelve identical calls, escalates at 3/5/8 and refuses the entire thirteenth batch", async () => {
	const repeated = Array.from({ length: 12 }, (_, i) => fauxAssistantMessage(read("missing", `id${i}`)));
	const { runtime, payloads, session, cwd } = await fixture(
		[
			...repeated,
			fauxAssistantMessage([fauxToolCall("write", { path: "never", content: "x" }), read("never")]),
			fauxAssistantMessage("The file is missing."),
		],
		{ payload: true, settings: { experimental: { repeatBreaker: true } } },
	);
	await runtime.prompt("Retry the lookup");
	expect(payloads).toHaveLength(14);
	expect(runtime.messages.at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "The file is missing." }],
	});
	expect(lastResult(payloads[2])).not.toContain("<system_reminder>");
	expect(lastResult(payloads[3])).toContain("one sentence");
	expect(lastResult(payloads[5])).toContain("5 times in a row");
	expect(lastResult(payloads[8])).toContain("Write your final response");
	const results = session
		.getEntries()
		.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []));
	expect(results).toHaveLength(14);
	for (const result of results.slice(-2)) {
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("was not executed");
	}
	await expect(readFile(join(cwd, "never"))).rejects.toMatchObject({ code: "ENOENT" });
});
it("counts equal adjacent batch members once and resets on a different call or user input", () => {
	const b = new RepeatBreaker();
	const first = fauxToolCall("read", { path: "a", offset: 1 }, { id: "first" });
	const copy = fauxToolCall("read", { offset: 1, path: "a" }, { id: "copy" });
	for (let i = 0; i < 2; i++) expect(b.observe([first, copy]).size).toBe(0);
	expect([...b.observe([first, copy]).keys()]).toEqual(["first"]);
	expect(b.observe([read("other"), first]).size).toBe(0);
	b.observe([first]);
	b.reset();
	expect(b.observe([first]).size).toBe(0);
});
it("finds the shortest cycle that ends the call history", () => {
	expect(trailingCycle(["a", "b", "a", "b", "a", "b"])).toEqual({ length: 2, repetitions: 3 });
	expect(trailingCycle(["x", "a", "a", "a"])).toEqual({ length: 1, repetitions: 3 });
	expect(trailingCycle([..."abcabcabc"])).toEqual({ length: 3, repetitions: 3 });
	// One call into the fourth round, the rotated cycle [b, c, a] has already run three times.
	expect(trailingCycle([..."abcabcabca"])).toEqual({ length: 3, repetitions: 3 });
	expect(trailingCycle([..."abcabcab"])).toEqual({ length: 1, repetitions: 1 });
	expect(trailingCycle([..."abcdefghiabcdefghiabcdefghi"])).toEqual({ length: 1, repetitions: 1 });
});
it("reminds once per repetition of a repeated call sequence and hands off after twelve", () => {
	const b = new RepeatBreaker();
	const reminders: { call: number; text: string }[] = [];
	for (let call = 1; call <= 24; call++) {
		const found = b.observe([read(call % 2 ? "a" : "b", `c${call}`)]);
		for (const text of found.values()) reminders.push({ call, text });
	}
	expect(reminders.map(({ call }) => call)).toEqual([6, 8, 10, 12, 14, 16, 18, 20, 22, 24]);
	expect(reminders[0]?.text).toContain("The same sequence of 2 tool calls has been repeated several times");
	expect(reminders[2]?.text).toContain("The same sequence of 2 tool calls has now run 5 times in a row");
	expect(reminders[5]?.text).toContain("Write your final response");
	expect(b.takeHandoff(true)).toContain("the same sequence of 2 tool calls ran 12 times in a row");
	expect(b.needsTextReply).toBe(true);
});
it("reminds again when a repeated call returns after a different one", () => {
	const b = new RepeatBreaker();
	const counts = ["a", "a", "a", "b", "a", "a", "a"].map((path, index) => b.observe([read(path, `r${index}`)]).size);
	expect(counts).toEqual([0, 0, 1, 0, 0, 0, 1]);
});
it("hands a repeated three-call loop over to a text reply", async () => {
	const round = (n: number) => [
		fauxAssistantMessage(read("a", `a${n}`)),
		fauxAssistantMessage(read("b", `b${n}`)),
		fauxAssistantMessage(read("c", `c${n}`)),
	];
	const { runtime, payloads } = await fixture(
		[
			...Array.from({ length: 12 }, (_, n) => round(n)).flat(),
			fauxAssistantMessage(read("d")),
			fauxAssistantMessage("Stuck between a, b and c."),
		],
		{ payload: true, settings: { experimental: { repeatBreaker: true } } },
	);
	await runtime.prompt("Cycle through the files");
	expect(lastResult(payloads[9])).toContain("The same sequence of 3 tool calls has been repeated several times");
	expect(lastResult(payloads.at(-1))).toContain("the same sequence of 3 tool calls ran 12 times in a row");
	expect(runtime.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "Stuck between a, b and c." }] });
});
it("starts a fresh streak after an admitted user prompt", async () => {
	const { runtime, payloads } = await fixture(
		[
			fauxAssistantMessage(read("x")),
			fauxAssistantMessage(read("x")),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage(read("x")),
			fauxAssistantMessage("done"),
		],
		{ payload: true, settings: { experimental: { repeatBreaker: true } } },
	);
	await runtime.prompt("first");
	await runtime.prompt("try again");
	expect(lastResult(payloads.at(-1))).not.toContain("<system_reminder>");
});
it.each(["find", "grep", "ls"])("keeps a complete recoverable %s preview and honors explicit limits", async (name) => {
	const args: Parameters<typeof fauxToolCall>[1] =
		name === "find" ? { pattern: "*.txt" } : name === "grep" ? { pattern: "needle", glob: "*.txt" } : {};
	const { runtime, payloads, cwd } = await fixture(
		[reply(name, args), reply(name, { ...args, limit: 100 }), fauxAssistantMessage("Done")],
		{ payload: true, activeTools: [name, "read"], settings: { experimental: { searchPreview: true } } },
	);
	for (let i = 0; i < 70; i++) await writeFile(join(cwd, `sample-${i}.txt`), "needle");
	await runtime.prompt("Inspect matches");
	const path = required(/\[Full result: (.+)\]/.exec(lastResult(payloads[1]))?.[1]);
	try {
		const whole = await readFile(path, "utf8");
		expect(whole).toContain("sample-36.txt");
		expect(lastResult(payloads[2])).toBe(whole);
	} finally {
		await rm(path);
	}
});
it("prunes only old successes after a checkpoint, restores exact output, and keeps the original journal intact", async () => {
	const calls = Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(read("data", `read-${i}`)));
	const { runtime, payloads, session, cwd, faux } = await fixture([...calls, fauxAssistantMessage("Reviewed")], {
		payload: true,
		settings: { experimental: { pruneOutputs: true } },
	});
	const raw = "old evidence ".repeat(900);
	await writeFile(join(cwd, "data"), raw);
	await runtime.prompt("review six independent steps");
	expect(payloads.every((p) => !p.some((m) => m.role === "toolResult" && text(m).includes("For exact output")))).toBe(
		true,
	);
	const entries = session.getEntries();
	const first = required(entries.find((e) => e.type === "message" && e.message.role === "assistant"));
	const resultId = required(entries.find((e) => e.type === "message" && e.message.role === "toolResult")).id;
	await session.appendCompaction("Reviewed earlier data.", first.id, 28000);
	faux.appendResponses([
		reply("context_fold", { action: "restore_to_file", fold_id: resultId }),
		fauxAssistantMessage("Restored"),
	]);
	await runtime.prompt("Recover the first result");
	const after = required(payloads.at(-2));
	const results = after.filter((m) => m.role === "toolResult");
	expect(text(results[0])).toContain(resultId);
	expect(text(results.at(-1))).toBe(raw);
	const last = lastResult(payloads.at(-1));
	const path = required(/Saved result \S+ to (.+)\. Use read/.exec(last)?.[1]);
	try {
		expect(await readFile(path, "utf8")).toBe(raw);
	} finally {
		await rm(path);
	}
	const entry = required(session.getEntry(resultId));
	expect(entry.type === "message" && entry.message.role === "toolResult" && text(entry.message)).toBe(raw);
});

it("restores the saved feature snapshot when resuming sessions created before and after a toggle", async () => {
	const { runtime, settings, faux } = await fixture([fauxAssistantMessage("First")], { persist: true });
	await runtime.prompt("Start");
	const first = required(runtime.sessionFile);
	settings.setExperimentalFeature("shellPreview", true);
	await runtime.newSession();
	faux.appendResponses([fauxAssistantMessage("Second")]);
	await runtime.prompt("Continue");
	const second = required(runtime.sessionFile);
	const preview = () => runtime.getToolDefinition("bash")?.description.includes("Long output is condensed.");
	expect(preview()).toBe(true);
	settings.setExperimentalFeature("shellPreview", false);
	await runtime.switchSession(first);
	expect(preview()).toBe(false);
	await runtime.switchSession(second);
	expect(preview()).toBe(true);
});

it("records the process selection for new and forked sessions", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("First"), fauxAssistantMessage("Second")], {
		persist: true,
		experimental: resolveExperimental({ shellPreview: true }),
		settings: { experimental: { compactPrompt: true } },
	});
	await runtime.prompt("Start");
	await runtime.newSession();
	await runtime.prompt("Another");
	const leaf = required(runtime.sessionManager.getLeafId());
	const checkSelection = () => {
		expect(runtime.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({
				type: "custom",
				customType: "notagent-lite:experimental",
				data: { sessionId: runtime.sessionId, enabled: ["shellPreview"] },
			}),
		);
	};
	checkSelection();
	await runtime.fork(leaf, { position: "at" });
	checkSelection();
});
