import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../src/core/index.ts";
import { finishedProcess } from "../../src/process/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { png, pngWidth } from "../tools/image-fixture.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

it("A follow-up queued while the run flushes pending shell output is delivered", async () => {
	const streaming = deferred();
	const answer = deferred();
	const flushing = deferred();
	const finishFlush = deferred();
	const { runtime, faux, session } = await fixture([
		async () => {
			streaming.resolve();
			await answer.promise;
			return fauxAssistantMessage("first answer");
		},
		fauxAssistantMessage("follow-up answer"),
	]);
	const append = session.appendMessage.bind(session);
	vi.spyOn(session, "appendMessage").mockImplementation(async (message) => {
		if (message.role === "bashExecution") {
			flushing.resolve();
			await finishFlush.promise;
		}
		return append(message);
	});
	const run = runtime.prompt("initial");
	await streaming.promise;
	await runtime.recordBashResult("echo shell", { output: "shell", exitCode: 0, cancelled: false, truncated: false });
	answer.resolve();
	await flushing.promise;
	const idle = runtime.waitForIdle();
	await runtime.followUp("late input");
	finishFlush.resolve();
	await Promise.all([run, idle]);
	expect(faux.state.callCount).toBe(2);
	expect(runtime.pendingMessageCount).toBe(0);
	expect(runtime.messages.map(({ role }) => role)).toEqual([
		"system",
		"user",
		"assistant",
		"bashExecution",
		"user",
		"assistant",
	]);
});

it("Input queued during tree navigation is delivered after it settles", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, session, faux } = await fixture(
		[fauxAssistantMessage("answer"), fauxAssistantMessage("after tree")],
		{
			extensions: [
				(pi) => {
					pi.on("session_before_tree", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		},
	);
	await runtime.prompt("first");
	const target = required(session.getBranch().find(({ type }) => type === "message"));
	const navigation = runtime.navigateTree(target.id);
	await entered.promise;
	await runtime.followUp("queued during tree");
	release.resolve();
	expect(await navigation).toMatchObject({ cancelled: false });
	await runtime.waitForIdle();
	expect(faux.state.callCount).toBe(2);
	expect(runtime.pendingMessageCount).toBe(0);
	expect(runtime.messages.flatMap((message) => (message.role === "user" ? [text(message)] : []))).toEqual([
		"queued during tree",
	]);
});

it.each(["input", "before_agent_start"] as const)(
	"abort settles a run whose %s handler never resolves",
	async (policy) => {
		const entered = deferred();
		const late = deferred();
		const { runtime, faux } = await fixture([], {
			extensions: [
				(pi) => {
					const hang = async () => {
						entered.resolve();
						await late.promise;
					};
					if (policy === "input") pi.on("input", hang);
					else pi.on("before_agent_start", hang);
				},
			],
		});
		const prompt = runtime.prompt("not sent");
		await entered.promise;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const done = vi.fn();
			const aborted = runtime.abort().then(done);
			await vi.advanceTimersByTimeAsync(1999);
			expect(done).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await Promise.all([prompt, aborted]);
			expect(runtime.isIdle).toBe(true);
		} finally {
			vi.useRealTimers();
			late.resolve();
		}
		expect(faux.state.callCount).toBe(0);
		expect(runtime.messages).toEqual([]);
	},
);

it("dispose completes while a session_before_switch handler hangs", async () => {
	const entered = deferred();
	const late = deferred();
	const { runtime } = await fixture([], {
		extensions: [
			(pi) => {
				pi.on("session_before_switch", async () => {
					entered.resolve();
					await late.promise;
				});
			},
		],
	});
	const switching = runtime.newSession();
	await entered.promise;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const done = vi.fn();
		const disposal = runtime.dispose().then(done);
		await vi.advanceTimersByTimeAsync(2000);
		expect(done).toHaveBeenCalledOnce();
		expect(await switching).toEqual({ cancelled: true });
		await disposal;
		expect(runtime.isIdle).toBe(true);
	} finally {
		late.resolve();
		vi.useRealTimers();
	}
});

it("Entries appended in session_shutdown are in the outgoing journal on quit and on replacement", async () => {
	const { runtime, session } = await fixture([fauxAssistantMessage("answer"), fauxAssistantMessage("new answer")], {
		persist: true,
		extensions: [
			(pi) => {
				pi.on("session_before_switch", (event, ctx) => {
					const target = required(ctx.sessionManager.getLeafId());
					pi.setLabel(target, "outgoing");
					pi.setSessionName("before switch");
					pi.appendEntry("before-switch", { target });
				});
				pi.on("session_shutdown", ({ reason }) => {
					expect(() => pi.sendUserMessage("disallowed")).toThrow("inactive");
					pi.setSessionName(reason);
					pi.appendEntry("shutdown", { reason });
				});
			},
		],
	});
	await runtime.prompt("old");
	const oldPath = required(runtime.sessionFile);
	const target = required(session.getLeafId());
	await runtime.newSession();
	expect(runtime.sessionName).toBeUndefined();
	const old = await SessionManager.open(oldPath);
	expect(old.getSessionName()).toBe("new");
	expect(old.getLabel(target)).toBe("outgoing");
	expect(old.getEntries()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ customType: "before-switch", data: { target } }),
			expect.objectContaining({ customType: "shutdown", data: { reason: "new" } }),
		]),
	);
	await old.close();

	await runtime.prompt("new");
	const newPath = required(runtime.sessionFile);
	await runtime.dispose();
	const quit = await SessionManager.open(newPath);
	expect(quit.getSessionName()).toBe("quit");
	expect(quit.getEntries()).toContainEqual(
		expect.objectContaining({ customType: "shutdown", data: { reason: "quit" } }),
	);
	await quit.close();
});

it("Before-tree and before-fork metadata writes stay in the branch they leave", async () => {
	const { runtime, session } = await fixture([fauxAssistantMessage("answer"), fauxAssistantMessage("second answer")], {
		extensions: [
			(pi) => {
				pi.on("session_before_tree", () => pi.appendEntry("before-tree", 1));
				pi.on("session_before_fork", () => pi.appendEntry("before-fork", 2));
			},
		],
	});
	await runtime.prompt("first");
	const first = required(session.getLeafId());
	await runtime.prompt("second");
	expect(await runtime.navigateTree(first)).toMatchObject({ cancelled: false });
	expect(session.getEntries()).toContainEqual(expect.objectContaining({ customType: "before-tree" }));
	expect(session.getBranch()).not.toContainEqual(expect.objectContaining({ customType: "before-tree" }));
	expect(await runtime.fork(first, { position: "at" })).toMatchObject({ cancelled: false });
	expect(session.getBranch()).toContainEqual(expect.objectContaining({ customType: "before-fork" }));
	expect(runtime.sessionManager.getBranch()).not.toContainEqual(expect.objectContaining({ customType: "before-fork" }));
});

it("A drain run with nothing left to admit sends no request", async () => {
	const started = deferred();
	const reply = deferred();
	const policyEntered = deferred();
	const admit = deferred();
	const queued = deferred();
	const draining = deferred();
	const finishBash = deferred();
	const { runtime, faux, session } = await fixture(
		[
			async () => {
				started.resolve();
				await reply.promise;
				return fauxAssistantMessage("first");
			},
			fauxAssistantMessage("unsolicited"),
		],
		{
			extensions: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						if (text !== "discard") return;
						policyEntered.resolve();
						await admit.promise;
					});
				},
			],
		},
	);
	const run = runtime.prompt("first");
	await started.promise;
	const followUp = runtime.followUp("discard");
	await policyEntered.promise;
	reply.resolve();
	await run;
	const append = session.appendMessage.bind(session);
	vi.spyOn(session, "appendMessage").mockImplementation(async (message) => {
		if (message.role === "bashExecution") {
			draining.resolve();
			await finishBash.promise;
		}
		return append(message);
	});
	runtime.subscribe((event) => {
		if (event.type === "queue_changed" && event.change.type === "enqueue") queued.resolve();
	});
	const shell = runtime.executeBash("console.log('shell')");
	await draining.promise;
	admit.resolve();
	await queued.promise;
	expect(runtime.phase).toBe("preflight");
	expect(runtime.clearQueue()).toEqual({ steering: [], followUp: [{ text: "discard", images: [] }] });
	finishBash.resolve();
	await Promise.all([shell, followUp, runtime.waitForIdle()]);
	expect(faux.state.callCount).toBe(1);
});

it("A failed announced commit closes its message with an uncommitted end", async () => {
	const { runtime, session } = await fixture();
	vi.spyOn(session, "appendCustomMessageEntry").mockRejectedValueOnce(new Error("journal rejected custom message"));
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		if (event.type === "message_start" || event.type === "message_end") events.push(event);
	});
	const message = { customType: "probe", content: "unsaved", display: true };
	await expect(runtime.sendCustomMessage(message)).rejects.toThrow("journal rejected custom message");
	expect(events).toEqual([
		expect.objectContaining({ type: "message_start", message: expect.objectContaining(message) }),
		expect.objectContaining({ type: "message_end", message: expect.objectContaining(message), uncommitted: true }),
	]);
	expect(session.getEntries()).toEqual([]);
});

it("Extensions receive turn_end with outcome aborted for an aborted turn", async () => {
	const ended = deferred();
	const seen: unknown[] = [];
	const { runtime, session } = await fixture([fauxAssistantMessage("long ".repeat(500))], {
		tokensPerSecond: 1000,
		extensions: [
			(pi) => {
				pi.on("turn_end", (event) => {
					seen.push({ outcome: event.outcome, canContinue: event.context.canContinue, id: event.messageEntryId });
					event.entries.push({ type: "custom", customType: "discard", data: null });
					ended.resolve();
				});
			},
		],
	});
	runtime.subscribe((event) => {
		if (event.type === "message_update") void runtime.abort();
	});
	await runtime.prompt("interrupt");
	await ended.promise;
	expect(seen).toEqual([{ outcome: "aborted", canContinue: false, id: expect.any(String) }]);
	expect(session.getEntries()).not.toContainEqual(expect.objectContaining({ customType: "discard" }));
});

it("A session_start custom message on a resumed session with an interrupted call is committed after the repair", async () => {
	const { runtime, cwd, model } = await fixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", ({ reason }) => {
					if (reason === "resume") pi.sendMessage({ customType: "resume", content: "startup", display: false });
				});
			},
		],
	});
	const source = SessionManager.create(cwd, cwd);
	await source.appendMessage({ role: "user", content: "previous", timestamp: 1 });
	await source.appendMessage({
		...fauxAssistantMessage(fauxToolCall("read", { path: "old" }, { id: "interrupted" })),
		api: model.api,
		model: model.id,
		provider: model.provider,
	});
	const path = required(source.getSessionFile());
	await source.close();
	expect(await runtime.switchSession(path)).toEqual({ cancelled: false });
	expect(runtime.sessionManager.pendingToolCalls()).toEqual([]);
	expect(runtime.messages.map(({ role }) => role)).toEqual(["user", "assistant", "toolResult", "custom"]);
	expect(runtime.messages[2]).toMatchObject({ toolCallId: "interrupted", isError: true });
	expect(runtime.messages[3]).toMatchObject({ customType: "resume", content: "startup" });
});

it.each(["custom message", "shell result"] as const)(
	"Repairs an interrupted exchange and commits an idle %s in one writer operation",
	async (kind) => {
		const { runtime, session, model } = await fixture();
		await session.appendMessage({ role: "user", content: "previous", timestamp: 1 });
		await session.appendMessage({
			...fauxAssistantMessage(fauxToolCall("read", { path: "old" }, { id: "interrupted" })),
			api: model.api,
			model: model.id,
			provider: model.provider,
		});
		const naming = deferred();
		runtime.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "toolResult")
				void runtime.setSessionName("queued behind commit").then(naming.resolve, naming.reject);
		});
		if (kind === "custom message") {
			await runtime.sendCustomMessage({ customType: "probe", content: "idle", display: false });
		} else {
			await runtime.recordBashResult("echo idle", { output: "idle", exitCode: 0, cancelled: false, truncated: false });
		}
		await naming.promise;
		expect(session.getEntries().slice(2)).toEqual([
			expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "toolResult" }) }),
			kind === "custom message"
				? expect.objectContaining({ type: "custom_message", customType: "probe" })
				: expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "bashExecution" }) }),
			expect.objectContaining({ type: "session_info", name: "queued behind commit" }),
		]);
	},
);

it("The user shell reports both output capture and process cleanup failures", async () => {
	const { runtime, shell } = await fixture();
	const capture = new Error("capture failed");
	const cleanup = new Error("cleanup failed");
	const stdout = new Readable({
		read() {
			this.destroy(capture);
		},
	});
	vi.spyOn(shell, "run").mockReturnValue({
		...finishedProcess({ kind: "exited", code: 0, drained: false }),
		stdout,
		kill: () => Promise.reject(cleanup),
	});
	await expect(runtime.executeUserShell("!command")).rejects.toMatchObject({
		name: "AggregateError",
		errors: [capture, cleanup],
	});
	expect(runtime.messages).toEqual([]);
});

it.each(["fork", "tree", "compact"] as const)(
	"Cancels a blocked before-%s policy at the abort deadline and discards its late answer",
	async (operation) => {
		const entered = deferred();
		const release = deferred();
		const { runtime, session } = await fixture(
			[fauxAssistantMessage("old evidence ".repeat(30)), fauxAssistantMessage("second answer")],
			{
				settings: { compaction: { enabled: false, keepRecentTokens: 15, reserveTokens: 100 } },
				extensions: [
					(pi) => {
						const wait = async () => {
							entered.resolve();
							await release.promise;
						};
						if (operation === "fork") pi.on("session_before_fork", wait);
						if (operation === "tree") pi.on("session_before_tree", wait);
						if (operation === "compact") {
							pi.on("session_before_compact", async ({ preparation }) => {
								await wait();
								return {
									compaction: {
										summary: "late checkpoint",
										firstKeptEntryId: preparation.firstKeptEntryId,
										tokensBefore: 1,
									},
								};
							});
						}
					},
				],
			},
		);
		await runtime.prompt("first");
		const target = required(session.getLeafId());
		await runtime.prompt("second");
		const leaf = session.getLeafId();
		const pending =
			operation === "compact"
				? expect(runtime.compact()).rejects.toThrow("Compaction cancelled")
				: expect(operation === "tree" ? runtime.navigateTree(target) : runtime.fork(target)).resolves.toMatchObject({
						cancelled: true,
					});
		await entered.promise;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const done = vi.fn();
			const cancellation = runtime.abort().then(done);
			await vi.advanceTimersByTimeAsync(1999);
			expect(done).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(done).toHaveBeenCalledOnce();
			await Promise.all([pending, cancellation]);
			release.resolve();
			await vi.advanceTimersByTimeAsync(1);
			expect(runtime.sessionManager).toBe(session);
			expect(session.getLeafId()).toBe(leaf);
			expect(session.getEntries()).not.toContainEqual(expect.objectContaining({ type: "compaction" }));
		} finally {
			release.resolve();
			vi.useRealTimers();
		}
	},
);

it("Clearing the queue at drain startup prevents an empty turn and its settlement policy", async () => {
	const streaming = deferred();
	const answer = deferred();
	const entered = deferred();
	const release = deferred();
	const beforeSettle = vi.fn();
	const { runtime, faux } = await fixture(
		[
			async () => {
				streaming.resolve();
				await answer.promise;
				return fauxAssistantMessage("first answer");
			},
		],
		{
			extensions: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						if (text !== "discard") return;
						entered.resolve();
						await release.promise;
					});
					pi.on("agent_before_settle", beforeSettle);
				},
			],
		},
	);
	const run = runtime.prompt("initial");
	await streaming.promise;
	const followUp = runtime.followUp("discard");
	await entered.promise;
	answer.resolve();
	await run;
	const restored: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "agent_start") restored.push(...runtime.clearQueue().followUp.map(({ text }) => text));
	});
	release.resolve();
	await followUp;
	await runtime.waitForIdle();
	expect(restored).toEqual(["discard"]);
	expect(faux.state.callCount).toBe(1);
	expect(beforeSettle).toHaveBeenCalledOnce();
});

it("resumes a legacy MCP result without resending its broken image or changing the stored original", async () => {
	const { cwd, runtime, payloads } = await fixture([fauxAssistantMessage("ok"), fauxAssistantMessage("next")], {
		payload: true,
		models: [{ id: "vision", input: ["text", "image"] }],
	});
	const session = SessionManager.create(cwd, cwd);
	const path = required(session.getSessionFile());
	const valid = { type: "image" as const, mimeType: "image/png", data: png(2, 2).toString("base64") };
	const broken = { ...valid, data: png(4, 4).subarray(0, 40).toString("base64") };
	const call = fauxToolCall("capture", {});
	await session.appendMessage({ role: "user", timestamp: Date.now(), content: "capture" });
	await session.appendMessage(fauxAssistantMessage(call));
	await session.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		isError: false,
		timestamp: Date.now(),
		details: { server: "demo", tool: "capture" },
		content: [broken, valid],
	});
	await session.close();
	await runtime.switchSession(path);
	await runtime.prompt("continue");
	await runtime.prompt("next");
	expect(payloads).toHaveLength(2);
	for (const payload of payloads) {
		expect(payload.find((m) => m.role === "toolResult")?.content).toEqual([
			{ type: "text", text: expect.stringContaining("Unreadable MCP image") },
			valid,
		]);
	}
	expect(JSON.stringify(await SessionManager.preview(path))).toContain(broken.data);
});

it("sends no attached image and no image of a tool result while images are blocked", async () => {
	const { runtime, cwd, payloads, settings } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("read", { path: "picture.png" })),
			fauxAssistantMessage("blocked"),
			fauxAssistantMessage("allowed"),
		],
		{
			payload: true,
			settings: { images: { blockImages: true } },
			models: [{ id: "vision", input: ["text", "image"] }],
		},
	);
	await writeFile(join(cwd, "picture.png"), png(4, 4));
	const image = { type: "image" as const, mimeType: "image/png", data: png(2, 2).toString("base64") };
	await runtime.prompt("look", { images: [image, image] });
	expect(payloads).toHaveLength(2);
	expect(JSON.stringify(payloads)).not.toContain('"type":"image"');
	const notice = { type: "text", text: "Image reading is disabled." };
	expect(payloads[1]?.find(({ role }) => role === "user")?.content).toEqual([{ type: "text", text: "look" }, notice]);
	expect(payloads[1]?.find(({ role }) => role === "toolResult")?.content).toContainEqual(notice);
	// The session keeps the images, so the setting can be turned off again.
	settings.setBlockImages(false);
	await runtime.prompt("again");
	expect(JSON.stringify(payloads[2]).split('"type":"image"')).toHaveLength(4);
});

it("applies the image size and WebSocket timeout settings", async () => {
	const { runtime, cwd, models } = await fixture(
		[fauxAssistantMessage(fauxToolCall("read", { path: "wide.png" })), fauxAssistantMessage("done")],
		{
			settings: { images: { autoResize: false }, websocketConnectTimeoutMs: 1234 },
			models: [{ id: "vision", input: ["text", "image"] }],
		},
	);
	await writeFile(join(cwd, "wide.png"), png(9000, 20));
	const stream = vi.spyOn(models, "streamSimple");
	await runtime.prompt("look");
	expect(stream.mock.calls[0]?.[2]?.websocketConnectTimeoutMs).toBe(1234);
	const result = runtime.messages.find(({ role }) => role === "toolResult");
	if (result?.role !== "toolResult") throw new Error("Expected the read result");
	const image = result.content.find((part) => part.type === "image");
	expect(image?.type === "image" && pngWidth(image.data)).toBe(9000);
});

it("removes hyperlinks, titles and other escape sequences from user shell output, also across chunks", async () => {
	const { runtime } = await fixture();
	const deltas: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "bash_execution_update") deltas.push(event.delta);
	});
	const link = "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ ";
	const parts = [`${link}\x1b]0;ti`, "tle\x07\x1b[3", "1mred\x1b[0m\x1b(B \x1b", "[1mdone"];
	const script = `(async () => { for (const part of ${JSON.stringify(parts)}) { process.stdout.write(part); await new Promise((next) => setTimeout(next, 60)); } })()`;
	const { output } = await runtime.executeBash(script);
	expect(output).toBe("link red done");
	expect(deltas.join("")).toBe("link red done");
});
