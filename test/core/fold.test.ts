import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { expect, it, vi } from "vitest";
import { SessionFoldIndex } from "../../src/core/fold-index.ts";
import { convertToLlm } from "../../src/core/index.ts";
import { FOLD_ENTRY_TYPE, FOLD_REMINDER_TYPE, pinFoldFrontier } from "../../src/fold/index.ts";
import * as fs from "../../src/fs/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

async function anthropicPayload(messages: Message[]) {
	const model = getBuiltinModel("anthropic", "claude-sonnet-4-6");
	let payload: unknown;
	const result = await builtinModels()
		.streamSimple(
			model,
			{ messages },
			{
				apiKey: "offline-test-key",
				cacheRetention: "short",
				onPayload: (body, physical) => {
					payload = pinFoldFrontier(body, physical.api);
					throw new Error("Captured test payload before dispatch");
				},
			},
		)
		.result();
	expect(result.errorMessage).toContain("Captured test payload before dispatch");
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("messages" in payload) ||
		!Array.isArray(payload.messages) ||
		!("system" in payload) ||
		!("tools" in payload)
	)
		throw new Error("Missing Anthropic payload fields");
	const blocks = payload.messages.flatMap((entry) => {
		const parts: unknown[] = Array.isArray(entry.content) ? entry.content : [entry.content];
		return parts.map((part) => JSON.stringify({ role: entry.role, part }));
	});
	return { system: JSON.stringify(payload.system), tools: JSON.stringify(payload.tools), blocks };
}

it.each([0, 200_000])("reports estimated context tokens for a model with window %s", async (contextWindow) => {
	const status = fauxToolCall("context_fold", { action: "status" });
	const { runtime, payloads } = await fixture([fauxAssistantMessage(status), fauxAssistantMessage("Done")], {
		models: [{ id: "status", contextWindow }],
		payload: true,
	});
	await runtime.prompt("Check the available steps.");
	const result = required(required(payloads[1]).find((message) => message.role === "toolResult"));
	expect(result).toMatchObject({ isError: false });
	expect(text(result)).toMatch(/^Context: about \d+ tokens\.\nNo finished steps to fold\.$/);
});

it("returns a transcript write failure to the model and keeps the projected fold in force", async () => {
	const retired = "retired evidence ".repeat(300);
	const { runtime, faux, payloads, session } = await fixture(
		[
			fauxAssistantMessage(retired),
			fauxAssistantMessage(
				fauxToolCall("context_fold", {
					action: "fold",
					summary: "Retained findings",
				}),
			),
			fauxAssistantMessage("Folded"),
		],
		{ payload: true },
	);
	await runtime.prompt("Gather evidence");
	await runtime.prompt("Fold the evidence");
	const fold = required(
		session.getEntries().find((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE),
	);
	const restore = fauxToolCall("context_fold", { action: "restore_to_file", fold_id: fold.id });
	faux.appendResponses([fauxAssistantMessage(restore), fauxAssistantMessage("Done")]);
	const write = vi.spyOn(fs, "writeFileAtomic").mockRejectedValueOnce(new Error("disk full"));
	try {
		await runtime.prompt("Recover the evidence");
		expect(write).toHaveBeenCalledOnce();
		const before = required(payloads.at(-2));
		const after = required(payloads.at(-1));
		expect(after.slice(0, before.length)).toEqual(before);
		const result = required(after.at(-1));
		expect(result).toMatchObject({ role: "toolResult", toolCallId: restore.id, isError: true });
		expect(text(result)).toBe("disk full");
		expect(after.map(text)).not.toContain(retired);
		expect(after.map(text).join("\n")).toContain("Retained findings");
		expect(session.getEntries().filter((entry) => entry.type === "custom")).toEqual([fold]);
	} finally {
		write.mockRestore();
	}
});

it("calls the real context_fold tool, keeps the provider prefix byte for byte and emits a reminder on growth", async () => {
	const large = "retired evidence ".repeat(240);
	const { runtime, faux, payloads } = await fixture([], {
		models: [{ id: "folding", contextWindow: 2000 }],
		payload: true,
		persist: true,
	});
	faux.setResponses([fauxAssistantMessage(large), fauxAssistantMessage("small finished step")]);
	await runtime.sendCustomMessage({ customType: FOLD_REMINDER_TYPE, content: "older reminder", display: false });
	await runtime.prompt("preserved first question");
	await runtime.prompt("preserved second question");
	const from = required(
		runtime.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant"),
	);
	faux.appendResponses([
		fauxAssistantMessage(
			fauxToolCall("context_fold", {
				action: "fold",
				from: from.id,
				to: from.id,
				summary: "one compact summary",
			}),
		),
		fauxAssistantMessage("done"),
	]);
	await runtime.prompt("fold old work");
	const before = required(payloads[2]);
	const after = required(payloads[3]);
	const boundary = before.findIndex((message) => text(message) === large);
	expect(boundary).toBeGreaterThanOrEqual(3);
	expect(JSON.stringify(before.slice(0, boundary))).toBe(JSON.stringify(after.slice(0, boundary)));
	expect(after.map(text)).toContain("older reminder");
	expect(before.map(text).join("\n")).toContain("[Context reminder:");
	expect(after.map(text).join("\n")).toContain("one compact summary");
	expect(after.map(text)).not.toContain(large);
	expect(after.map(text)).toContain("preserved second question");
	const [beforeWire, afterWire] = await Promise.all([anthropicPayload(before), anthropicPayload(after)]);
	const changedAt = beforeWire.blocks.findIndex((block) => block.includes(large));
	expect(changedAt).toBeGreaterThanOrEqual(2);
	expect(afterWire.blocks.slice(0, changedAt)).toEqual(beforeWire.blocks.slice(0, changedAt));
	expect(afterWire.system).toBe(beforeWire.system);
	expect(afterWire.tools).toBe(beforeWire.tools);
	expect(
		runtime.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE),
	).toHaveLength(1);
	const usage = runtime.getSessionStats().requests.at(-1)?.usage.totalTokens;
	expect(runtime.getContextUsage()?.tokens).toBe(usage);
	const path = required(runtime.sessionFile);
	await runtime.newSession();
	await runtime.switchSession(path);
	expect(runtime.getContextUsage()?.tokens).toBe(usage);
});

it("applies a fold batched with a read and sends both paired results in the next request", async () => {
	const retired = "earlier evidence ".repeat(240);
	const { runtime, faux, cwd, payloads, session } = await fixture([fauxAssistantMessage(retired)], { payload: true });
	await writeFile(join(cwd, "next.txt"), "fresh evidence");
	await runtime.prompt("Investigate the first result");
	const fold = fauxToolCall("context_fold", { action: "fold", summary: "Retained findings" }, { id: "toolu_fold" });
	const read = fauxToolCall("read", { path: "next.txt" }, { id: "toolu_read" });
	faux.appendResponses([fauxAssistantMessage([fold, read]), fauxAssistantMessage("Finished")]);
	await runtime.prompt("Continue the investigation");

	expect(payloads).toHaveLength(3);
	const after = required(payloads[2]);
	expect(after.map(text).join("\n")).toContain("Retained findings");
	expect(after.map(text)).not.toContain(retired);
	const batch = after.findIndex((message) => message.role === "assistant");
	expect(after[batch]).toMatchObject({ role: "assistant", content: [fold, read] });
	expect(after.slice(batch + 1)).toEqual([
		expect.objectContaining({ role: "toolResult", toolCallId: fold.id, isError: false }),
		expect.objectContaining({ role: "toolResult", toolCallId: read.id, isError: false }),
	]);
	expect(text(required(after.at(-1)))).toContain("fresh evidence");
	expect(
		session.getEntries().filter((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE),
	).toHaveLength(1);
	const wire = await anthropicPayload(after);
	for (const call of [fold, read]) {
		expect(wire.blocks.some((block) => block.includes(`"id":"${call.id}"`))).toBe(true);
		expect(wire.blocks.some((block) => block.includes(`"tool_use_id":"${call.id}"`))).toBe(true);
	}
});

it("returns the context_fold tail guard as a tool error without appending fold metadata", async () => {
	const { runtime, faux } = await fixture([
		fauxAssistantMessage("smaller folded step ".repeat(30)),
		fauxAssistantMessage("large tail ".repeat(600)),
	]);
	await runtime.prompt("first question");
	await runtime.prompt("second question");
	const from = required(
		runtime.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant"),
	);
	faux.appendResponses([
		fauxAssistantMessage(
			fauxToolCall("context_fold", {
				action: "fold",
				from: from.id,
				to: from.id,
				summary: "should be rejected",
			}),
		),
		fauxAssistantMessage("done"),
	]);
	await runtime.prompt("try a fold");
	expect(
		runtime.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE),
	).toBe(false);
	const error = required(runtime.messages.find((message) => message.role === "toolResult"));
	expect(error).toMatchObject({ isError: true });
	if (error.role === "toolResult") expect(text(error)).toMatch(/re-sent without the prompt cache/);
});

it("Does constant branch and overlay bookkeeping per appended message with folding enabled", async () => {
	const { runtime, faux, session } = await fixture([
		fauxAssistantMessage("retired evidence ".repeat(240)),
		fauxAssistantMessage("recent answer"),
	]);
	await runtime.prompt("first");
	await runtime.prompt("second");
	const from = required(
		session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant"),
	);
	faux.appendResponses([
		fauxAssistantMessage(
			fauxToolCall("context_fold", {
				action: "fold",
				from: from.id,
				to: from.id,
				summary: "preserved fold summary",
			}),
		),
		fauxAssistantMessage("fold complete"),
	]);
	await runtime.prompt("fold");
	expect(runtime.messages).toContainEqual(
		expect.objectContaining({ content: expect.stringContaining("preserved fold summary") }),
	);

	const branch = vi.spyOn(session, "getBranch");
	const entry = vi.spyOn(session, "getEntry");
	const projection = vi.spyOn(session, "getProjectionView");
	faux.appendResponses(Array.from({ length: 48 }, () => fauxAssistantMessage("reply")));
	for (let i = 0; i < 48; i++) {
		// Unrelated extension state should not invalidate the cached folded transcript.
		await session.appendCustomEntry("extension-state", { i });
		entry.mockClear();
		await runtime.prompt(`later question ${i}`);
		expect(entry.mock.calls.length).toBeLessThanOrEqual(6);
	}
	expect(branch).not.toHaveBeenCalled();
	expect(projection.mock.calls.filter(([overlay]) => overlay?.length)).toHaveLength(0);
	expect(runtime.messages).toContainEqual(
		expect.objectContaining({ content: expect.stringContaining("preserved fold summary") }),
	);
});

it("Appends only the new fold entries and rebuilds after a context edit or leaf move", async () => {
	const session = SessionManager.inMemory();
	const index = new SessionFoldIndex(session);
	const first = await session.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const analysis = index.analysis();
	const { entriesProcessed, rebuilds } = analysis.stats;
	const branch = vi.spyOn(session, "getBranch");

	const second = await session.appendMessage(fauxAssistantMessage("reply"));
	expect(index.analysis().indexOf(second)).toBe(1);
	expect(analysis.stats).toMatchObject({ entriesProcessed: entriesProcessed + 1, rebuilds });
	expect(branch).not.toHaveBeenCalled();

	await session.appendContextEdit(second, { content: "edited reply" });
	expect(index.analysis().stats.rebuilds).toBe(rebuilds + 1);
	expect(branch).not.toHaveBeenCalled();

	session.branch(first);
	branch.mockClear();
	expect(index.analysis().branch.map(({ id }) => id)).toEqual([first]);
	expect(analysis.indexOf(second)).toBeUndefined();
	expect(analysis.stats.rebuilds).toBe(rebuilds + 2);
	expect(branch).toHaveBeenCalledOnce();
});

it("removes folding from the prompt and restores raw history immediately and at the next request", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, session, faux, payloads } = await fixture(
		[fauxAssistantMessage("original answer"), fauxAssistantMessage("recent answer")],
		{ payload: true, settings: { contextFolding: false } },
	);
	await runtime.prompt("older question");
	await runtime.prompt("recent question");
	const original = required(
		session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant"),
	);
	await session.appendCustomEntry(FOLD_ENTRY_TYPE, {
		firstEntryId: original.id,
		lastEntryId: original.id,
		summary: "recorded summary",
	});
	await runtime.sendCustomMessage({ customType: FOLD_REMINDER_TYPE, content: "standing reminder", display: false });
	expect(runtime.getActiveTools()).not.toContain("context_fold");
	expect(runtime.systemPrompt).not.toContain("context_fold");
	expect(convertToLlm(runtime.messages).map(text)).toContain("original answer");

	runtime.setContextFoldingEnabled(true);
	expect(runtime.getActiveTools()).toContain("context_fold");
	expect(runtime.systemPrompt).toContain("context_fold");
	expect(convertToLlm(runtime.messages).map(text).join("\n")).toContain("recorded summary");
	faux.appendResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage(fauxToolCall("read", { path: "missing.txt" }));
		},
		fauxAssistantMessage("continued after settings change"),
	]);
	const pending = runtime.prompt("next request");
	await entered.promise;
	try {
		runtime.setContextFoldingEnabled(false);
		expect(runtime.systemPrompt).toContain("context_fold");
		expect(convertToLlm(runtime.messages).map(text).join("\n")).toContain("recorded summary");
	} finally {
		release.resolve();
	}
	await pending;
	const request = required(payloads.at(-1));
	expect(getCurrentTools(request).map(({ name }) => name)).not.toContain("context_fold");
	expect(request[0]?.content).not.toContain("context_fold");
	expect(request.map(text)).toContain("original answer");
	expect(request.map(text)).not.toContain("standing reminder");
	expect(convertToLlm(runtime.messages).map(text)).toContain("original answer");

	runtime.setContextFoldingEnabled(true);
	expect(convertToLlm(runtime.messages).map(text).join("\n")).toContain("recorded summary");
	expect(convertToLlm(runtime.messages).map(text)).not.toContain("original answer");
});

/** Ten reads whose model never answers a reminder; the window makes a reminder due every 1000 tokens. */
async function ignoreReminders(options: { settings?: { automaticFolding: boolean }; activeTools?: string[] }) {
	const { runtime, faux, payloads, session, cwd } = await fixture([], {
		models: [{ id: "ignoring", contextWindow: 4000 }],
		payload: true,
		...options,
	});
	await writeFile(join(cwd, "data.txt"), "evidence ".repeat(200));
	faux.setResponses([
		...Array.from({ length: 10 }, (_, step) =>
			fauxAssistantMessage([{ type: "text", text: `Finding ${step}.` }, fauxToolCall("read", { path: "data.txt" })]),
		),
		fauxAssistantMessage("Done"),
	]);
	await runtime.prompt("Read the evidence ten times.");
	const folds = session.getEntries().filter((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE);
	return { folds, last: required(payloads.at(-1)).map(text).join("\n"), runtime, faux, payloads };
}

it("folds on its own after an unanswered reminder, and the model can read a folded result by its listed id", async () => {
	const { folds, last, runtime, faux, payloads } = await ignoreReminders({});
	expect(folds.length).toBeGreaterThan(0);
	for (const fold of folds) expect(fold).toMatchObject({ data: { automatic: true } });
	expect(last).toContain("Folded automatically because the context reminder went unanswered.");
	expect(last).toContain("- Finding 0.");
	const id = required(/^- (\S+) read data\.txt ~\d+$/m.exec(last)?.[1]);
	faux.appendResponses([
		fauxAssistantMessage(fauxToolCall("context_fold", { action: "read", entry_id: id })),
		fauxAssistantMessage("Found it"),
	]);
	await runtime.prompt("Quote the first evidence.");
	const result = required(required(payloads.at(-1)).findLast((message) => message.role === "toolResult"));
	expect(result).toMatchObject({ isError: false });
	expect(text(result)).toContain("evidence evidence");
});

it("packs a large result after two requests and returns it by its id", async () => {
	const { runtime, faux, payloads, session, cwd } = await fixture([], {
		payload: true,
		settings: { experimental: { packOutputs: true } },
	});
	await writeFile(join(cwd, "data.txt"), `start\n${"evidence\n".repeat(1500)}end`);
	await writeFile(join(cwd, "small.txt"), "small");
	const read = (path: string) => fauxAssistantMessage(fauxToolCall("read", { path }));
	faux.setResponses([read("data.txt"), read("small.txt"), read("small.txt"), fauxAssistantMessage("Done")]);
	await runtime.prompt("Read the files.");
	const first = (request: number) =>
		text(required(required(payloads[request]).find((message) => message.role === "toolResult")));
	expect(first(1).length).toBeGreaterThan(13_000);
	expect(first(2)).toBe(first(1));
	expect(first(3)).toMatch(/^\[Packed read result: \d+ characters[\s\S]*start\n[\s\S]*end$/);
	const id = required(/entry_id "([^"]+)"/.exec(first(3))?.[1]);
	expect(JSON.stringify(session.getEntry(id))).toContain("evidence\\nevidence");
	faux.appendResponses([
		fauxAssistantMessage(fauxToolCall("context_fold", { action: "read", entry_id: id })),
		fauxAssistantMessage("Found it"),
	]);
	await runtime.prompt("Quote it.");
	const result = required(required(payloads.at(-1)).findLast((message) => message.role === "toolResult"));
	expect(result).toMatchObject({ isError: false });
	expect(text(result)).toContain("evidence\nevidence");
});

it.each([
	["the setting is off", { settings: { automaticFolding: false } }],
	["the model cannot call context_fold", { activeTools: ["read"] }],
])("does not fold on its own when %s", async (_reason, options) => {
	const { folds, last } = await ignoreReminders(options);
	expect(folds).toEqual([]);
	expect(last.match(/\[Context reminder:/g)?.length).toBeGreaterThan(1);
});
