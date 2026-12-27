import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { BranchSummaryBudgetError } from "../../src/compaction/index.ts";
import { SettingsManager } from "../../src/config/index.ts";
import type { RuntimeEvent, SessionDependencies } from "../../src/core/index.ts";
import { defineTool } from "../../src/extensions/index.ts";
import { finishedProcess } from "../../src/process/index.ts";
import { ResourceLoader } from "../../src/resources/index.ts";
import { SessionBusyError, SessionManager } from "../../src/session/index.ts";
import * as tools from "../../src/tools/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

const submit = {
	event: "UserPromptSubmit",
	source: "test",
	timeout_ms: 2000,
	command: `const { prompt } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
		if (prompt === "denied") console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "queue denied" } }));
		if (prompt === "allowed") console.log("queued hook context");`,
} as const;

it("rejects denied queued prompts before enqueue and keeps accepted hook context with the admitted prompt", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, payloads } = await fixture(
		[
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("initial");
			},
			fauxAssistantMessage("continued"),
		],
		{ hooks: [submit], payload: true },
	);
	const run = runtime.prompt("initial");
	await entered.promise;
	try {
		await expect(runtime.steer("denied")).rejects.toThrow("queue denied");
		expect(runtime.pendingMessageCount).toBe(0);
		await runtime.followUp("allowed");
		expect(runtime.getFollowUpMessages()).toEqual(["allowed"]);
	} finally {
		release.resolve();
		await run;
	}
	expect(payloads[1]?.at(-2)).toMatchObject({ role: "user", content: [{ type: "text", text: "allowed" }] });
	expect(text(payloads[1]?.at(-1))).toContain("queued hook context");
	expect(runtime.messages.some((message) => message.role === "user" && text(message) === "denied")).toBe(false);
});

it("closes a streamed message with an uncommitted event when the journal rejects it", async () => {
	const { runtime, session } = await fixture([fauxAssistantMessage("unsaved")]);
	const append = session.appendMessage.bind(session);
	vi.spyOn(session, "appendMessage").mockImplementation((message) =>
		message.role === "assistant" ? Promise.reject(new Error("journal refused")) : append(message),
	);
	const events: RuntimeEvent[] = [];
	runtime.subscribe((event) => {
		events.push(event);
	});
	await expect(runtime.prompt("question")).rejects.toThrow("journal refused");
	const ended = events.filter((event) => event.type === "message_end" && event.message.role === "assistant");
	expect(ended).toEqual([expect.objectContaining({ uncommitted: true })]);
	expect(runtime.messages.map(({ role }) => role)).toEqual(["system", "user"]);
});

it("keeps an admitted startup write owned through abort and waits for it before reporting idle", async () => {
	const { runtime, session } = await fixture([]);
	const entered = deferred();
	const release = deferred();
	const append = session.appendMessage.bind(session);
	vi.spyOn(session, "appendMessage").mockImplementation(async (message) => {
		if (message.role === "user") {
			entered.resolve();
			await release.promise;
		}
		return append(message);
	});
	const run = runtime.prompt("accepted");
	await entered.promise;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let idle = false;
	const cancellation = runtime.abort().then(() => {
		idle = true;
	});
	try {
		await vi.advanceTimersByTimeAsync(2100);
		expect(idle).toBe(false);
		expect(runtime.phase).not.toBe("idle");
	} finally {
		vi.useRealTimers();
		release.resolve();
		await Promise.all([cancellation, run]);
	}
	expect(runtime.messages.map(({ role }) => role)).toEqual(["system", "user"]);
});

it("ends a batch when the extension blocks its only call with terminate", async () => {
	const { runtime, faux } = await fixture(
		[fauxAssistantMessage(fauxToolCall("read", { path: "unused" })), fauxAssistantMessage("unreachable")],
		{
			extensions: [
				(pi) => {
					pi.on("tool_call", () => ({ block: true, reason: "denied", terminate: true }));
				},
			],
		},
	);
	await runtime.prompt("request");
	expect(faux.state.callCount).toBe(1);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "toolResult", content: [{ text: "denied" }] });
});

it.each([
	{ second: "normal", requests: 2 },
	{ second: "extension denial", requests: 2 },
	{ second: "hook denial", requests: 1 },
	{ second: "terminating extension denial", requests: 1 },
])("continues a tool batch based on every result when the second call is a $second", async ({ second, requests }) => {
	const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }));
	const { runtime, faux } = await fixture(
		[
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "first" }), fauxToolCall("probe", {}, { id: "second" })]),
			fauxAssistantMessage("continued"),
		],
		{
			customTools: [
				defineTool({ name: "probe", label: "Probe", description: "Test", parameters: Type.Object({}), execute }),
			],
			extensions: [
				(pi) => {
					pi.on("tool_call", ({ toolCallId }) => {
						if (toolCallId === "first" || second === "terminating extension denial")
							return { block: true, reason: "terminate", terminate: true };
						if (second === "extension denial") return { block: true, reason: "ordinary denial" };
					});
				},
			],
			hooks:
				second === "hook denial"
					? [
							{
								event: "PreToolUse",
								source: "test",
								timeout_ms: 2000,
								command: 'console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "hook denied" } }))',
							},
						]
					: [],
		},
	);
	await runtime.prompt("request");
	expect(faux.state.callCount).toBe(requests);
	expect(execute).toHaveBeenCalledTimes(second === "normal" ? 1 : 0);
	expect(runtime.messages.filter(({ role }) => role === "toolResult")).toHaveLength(2);
});

it("rechecks the rebuilt request and avoids dispatch if the checkpoint still leaves it oversized", async () => {
	const { runtime, faux, payloads } = await fixture(
		[
			fauxAssistantMessage("old evidence ".repeat(20)),
			fauxAssistantMessage("previous reply"),
			fauxAssistantMessage("checkpoint"),
			fauxAssistantMessage("unreachable"),
		],
		{
			models: [{ id: "small", contextWindow: 2400 }],
			activeTools: [],
			folding: false,
			settings: { compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 15 } },
			payload: true,
		},
	);
	await runtime.prompt("first");
	await runtime.prompt("second");
	await runtime.prompt("large submitted text ".repeat(680));
	expect(faux.state.callCount).toBe(3);
	expect(payloads).toHaveLength(3);
	expect(runtime.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "error",
		errorMessage: "Request still exceeds the context budget after compaction",
	});
});

it("reports hook cleanup failure as a diagnostic while enforcing the hook denial", async () => {
	const hookShell: tools.ShellBackend = {
		dialect: "bash",
		executable: "hook",
		version: "test",
		run: () => finishedProcess({ kind: "timeout", terminationError: new Error("cleanup refused") }),
	};
	const { runtime, faux } = await fixture([], { hooks: [submit], hookShell });
	const diagnostics: unknown[] = [];
	runtime.subscribe((event) => {
		if (event.type === "hook_diagnostic") diagnostics.push(event.diagnostic);
	});
	await expect(runtime.prompt("denied")).rejects.toThrow(/timed out/);
	expect(faux.state.callCount).toBe(0);
	expect(diagnostics).toContainEqual(
		expect.objectContaining({ kind: "pipe-cleanup", message: expect.stringContaining("cleanup refused") }),
	);
});

it("shows pipe cutoff, running descendants, and cleanup errors in shell results and the transcript", async () => {
	const { runtime, shell } = await fixture();
	const result = await runtime.executeBash("command", undefined, {
		operations: {
			async exec() {
				return {
					exitCode: 0,
					outputIncomplete: true,
					descendantsMayBeRunning: true,
					terminationError: "cleanup refused",
				};
			},
		},
	});
	expect(result.truncated).toBe(true);
	expect(result.output).toContain("Output was cut off");
	expect(result.output).toContain("Descendant processes may still be running");
	expect(result.output).toContain("cleanup refused");
	expect(runtime.messages.at(-1)).toMatchObject({ role: "bashExecution", output: result.output });

	vi.spyOn(shell, "run").mockReturnValue(
		finishedProcess({
			kind: "exited",
			code: 0,
			drained: false,
			descendantsMayBeRunning: true,
			terminationError: new Error("tree cleanup refused"),
		}),
	);
	const direct = await runtime.executeBash("owned command");
	expect(direct).toMatchObject({ truncated: true, exitCode: 0 });
	expect(direct.output).toContain("Descendant processes may still be running");
	expect(direct.output).toContain("tree cleanup refused");
});

it("surfaces a busy resume as SessionBusyError and publishes torn-tail recovery on a later resume", async () => {
	const { runtime, cwd } = await fixture();
	const target = SessionManager.create(cwd, cwd);
	try {
		await target.appendMessage({ role: "user", content: "previous", timestamp: 1 });
		const path = required(target.getSessionFile());
		const original = runtime.sessionId;
		await expect(runtime.switchSession(path)).rejects.toBeInstanceOf(SessionBusyError);
		expect(runtime.sessionId).toBe(original);
		await target.close();
		await appendFile(path, '{"type":"message"');
		const events: RuntimeEvent[] = [];
		runtime.subscribe((event) => {
			events.push(event);
		});
		await runtime.switchSession(path);
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "session_recovered",
				recovery: expect.objectContaining({ bytesRemoved: expect.any(Number) }),
			}),
		);
	} finally {
		await target.close();
	}
});

it("switches workspace trust, settings, hooks and context together and publishes skipped context", async () => {
	let build: (candidate: SessionManager) => Promise<SessionDependencies> = async () => {
		throw new Error("Unexpected build");
	};
	const { runtime, cwd, models, shell } = await fixture([], {
		hooks: [
			{ ...submit, command: 'console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "old hook" } }))' },
		],
		buildGeneration: (candidate) => build(candidate),
	});
	const targetCwd = join(cwd, "other");
	const agentDir = join(cwd, "agent");
	await mkdir(join(targetCwd, ".notagent-lite"), { recursive: true });
	await mkdir(agentDir);
	await writeFile(join(targetCwd, "AGENTS.md"), "TARGET PRIVATE CONTEXT");
	await writeFile(
		join(targetCwd, ".notagent-lite", "hooks.json"),
		JSON.stringify([{ ...submit, source: undefined, command: "process.exit(2)" }]),
	);
	const target = SessionManager.create(targetCwd, targetCwd);
	await target.appendMessage({ role: "user", content: "new workspace", timestamp: 1 });
	const path = required(target.getSessionFile());
	await target.close();
	build = async (candidate) => ({
		models,
		shell,
		agentDir,
		projectTrusted: false,
		settings: SettingsManager.inMemory({ defaultTools: ["read"] }),
		resources: new ResourceLoader({ cwd: candidate.getCwd(), agentDir, projectTrusted: true }),
	});
	const diagnostics: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "resource_diagnostic") diagnostics.push(event.diagnostic.message);
	});
	await runtime.switchSession(path);
	expect(runtime.projectTrusted).toBe(false);
	expect(runtime.sessionManager.getCwd()).toBe(targetCwd);
	expect(runtime.getActiveTools()).toEqual(["read"]);
	expect(runtime.systemPrompt).not.toContain("TARGET PRIVATE CONTEXT");
	expect(diagnostics.some((diagnostic) => diagnostic.includes("Skipped automatic context"))).toBe(true);
	await expect(runtime.prompt("permitted")).resolves.toBeUndefined();
});

const tinyTool = (name: string) =>
	defineTool({
		name,
		label: name,
		description: `Review definition for ${name}`,
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "winning tool" }], details: {} };
		},
	});

it("refreshes the catalog once after staggered registrations and uses the winning override for model and metadata", async () => {
	let install: () => Promise<void> = async () => {
		throw new Error("No extension");
	};
	const { runtime, payloads } = await fixture(
		[fauxAssistantMessage(fauxToolCall("read", {})), fauxAssistantMessage("done")],
		{
			payload: true,
			extensions: [
				(pi) => {
					pi.registerTool(tinyTool("read"));
					install = async () => {
						for (const name of ["extra1", "extra2", "extra3"]) {
							pi.registerTool(tinyTool(name));
							await Promise.resolve();
						}
					};
				},
			],
		},
	);
	const registrations = vi.spyOn(runtime.extensionRunner, "getAllRegisteredTools");
	await install();
	expect(registrations).not.toHaveBeenCalled();
	expect(runtime.getAllTools().filter(({ name }) => name.startsWith("extra"))).toHaveLength(3);
	expect(registrations).toHaveBeenCalledTimes(1);
	expect(runtime.getToolDefinition("read")?.description).toBe("Review definition for read");
	await runtime.prompt("use read");
	expect(text(payloads[1]?.at(-1))).toBe("winning tool");
});

it("returns false from pi.setModel when provider authentication is unavailable", async () => {
	let accepted: boolean | undefined;
	const { runtime, models, model } = await fixture([fauxAssistantMessage("done")], {
		extensions: [
			(pi) => {
				pi.on("input", async () => {
					accepted = await pi.setModel(required(models.getModel("unauthenticated", "missing-key")));
				});
			},
		],
	});
	const provider = fauxProvider({ provider: "unauthenticated", models: [{ id: "missing-key" }] }).provider;
	models.registerProvider({ ...provider, auth: { apiKey: { name: "missing key", resolve: async () => undefined } } });
	await runtime.prompt("check");
	expect(accepted).toBe(false);
	expect(runtime.model).toBe(model);
	expect(runtime.sessionManager.getEntries().some(({ type }) => type === "model_change")).toBe(false);
});

it("resolves the unprefixed hook shell and the search backend once for the generation", async () => {
	const { spawnOwned } = await import("../../src/process/index.ts");
	const hookShell: tools.ShellBackend = {
		dialect: "bash",
		executable: process.execPath,
		version: "test",
		run: (command, options) => spawnOwned(process.execPath, ["-e", command], options),
	};
	const hookProbe = vi.spyOn(tools, "resolveShellBackend").mockResolvedValue(hookShell);
	const searchProbe = vi.spyOn(tools, "resolveSearchBackend").mockResolvedValue("none");
	try {
		const { runtime } = await fixture([], {
			hooks: [submit],
			settings: { shellCommandPrefix: "writes a prefix to stdout" },
		});
		await expect(runtime.prompt("denied")).rejects.toThrow("queue denied");
		await expect(runtime.prompt("denied")).rejects.toThrow("queue denied");
		expect(hookProbe).toHaveBeenCalledExactlyOnceWith({ shell: "bash", shellPath: process.execPath });
		expect(searchProbe).toHaveBeenCalledTimes(1);
	} finally {
		hookProbe.mockRestore();
		searchProbe.mockRestore();
	}
});

it("cancels an active turn hook and skips the rest of that hook chain", async () => {
	const active = deferred();
	const cancelled = deferred();
	const requested: string[] = [];
	const hookShell: tools.ShellBackend = {
		dialect: "bash",
		executable: "hook",
		version: "test",
		run: (command, options) => {
			requested.push(command);
			active.resolve();
			const done = new Promise<Awaited<ReturnType<typeof finishedProcess>["done"]>>((resolve) => {
				options.signal?.addEventListener(
					"abort",
					() => {
						resolve({ kind: "aborted" });
						cancelled.resolve();
					},
					{ once: true },
				);
			});
			return { ...finishedProcess({ kind: "aborted" }), done };
		},
	};
	const { runtime } = await fixture([fauxAssistantMessage("slow response ".repeat(30))], {
		tokensPerSecond: 1000,
		hookShell,
		hooks: ["first", "second"].map((command) => ({ event: "TurnStarted", command, source: "test", timeout_ms: 2000 })),
	});
	const run = runtime.prompt("interrupt");
	await active.promise;
	await runtime.abort();
	await cancelled.promise;
	await run;
	expect(requested).toEqual(["first"]);
});

it("joins model shutdown for every disposal caller", async () => {
	const { runtime, models } = await fixture();
	const entered = deferred();
	const release = deferred();
	const close = models.close.bind(models);
	const closing = vi.spyOn(models, "close").mockImplementation(async () => {
		entered.resolve();
		await release.promise;
		await close();
	});
	const first = runtime.dispose();
	await entered.promise;
	try {
		expect(runtime.dispose()).toBe(first);
		expect(closing).toHaveBeenCalledTimes(1);
	} finally {
		release.resolve();
		await first;
	}
});

it("returns the images of the chosen prompt from a fork and from tree navigation", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("seen")], {
		models: [{ id: "vision", input: ["text", "image"] }],
	});
	const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
	await runtime.prompt("look", { images: [image] });
	const { id } = required(
		runtime.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user"),
	);
	const draft = { cancelled: false, editorText: "look", editorImages: [image] };
	expect(await runtime.navigateTree(id)).toEqual(draft);
	expect(await runtime.fork(id)).toEqual(draft);
});

it("honours a fork handler's request to suppress editor restoration", async () => {
	let suppress = false;
	const { runtime } = await fixture([fauxAssistantMessage("first"), fauxAssistantMessage("second")], {
		extensions: [
			(pi) => {
				pi.on("session_before_fork", () => ({ skipConversationRestore: suppress }));
			},
		],
	});
	await runtime.prompt("restore this");
	const first = required(
		runtime.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user"),
	);
	expect(await runtime.fork(first.id)).toEqual({ cancelled: false, editorText: "restore this" });
	await runtime.prompt("skip this");
	const second = required(
		runtime.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user"),
	);
	suppress = true;
	expect(await runtime.fork(second.id)).toEqual({ cancelled: false });
});

it("delivers extension message start and end around replacement startup's durable custom append", async () => {
	const lifecycle: string[] = [];
	let withSessionSawMessage = false;
	const themes: unknown[] = [];
	const { runtime } = await fixture([], {
		applyThemePaths: (paths) => {
			themes.push(...paths);
		},
		extensions: [
			(pi) => {
				pi.on("session_start", ({ reason }) => {
					if (reason === "new") pi.sendMessage({ customType: "startup", content: "new generation", display: true });
				});
				pi.on("message_start", ({ message }) => {
					if (message.role === "custom") lifecycle.push("start");
				});
				pi.on("message_end", ({ message }) => {
					if (message.role === "custom") lifecycle.push("end");
				});
				pi.on("resources_discover", ({ reason }) => ({ themePaths: [`${reason}.json`] }));
			},
		],
	});
	await runtime.newSession({
		async withSession(ctx) {
			withSessionSawMessage = ctx.sessionManager.getEntries().some(({ type }) => type === "custom_message");
		},
	});
	expect(lifecycle).toEqual(["start", "end"]);
	expect(withSessionSawMessage).toBe(true);
	expect(themes).toHaveLength(2);
	expect(themes[1]).toMatchObject({
		path: expect.stringContaining("startup.json"),
		metadata: { source: expect.stringContaining("inline") },
	});
});

it("revalidates the final extension drafts before applying any journal changes", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("answer")], {
		extensions: [
			(pi) => {
				pi.on("agent_before_settle", () => ({ entries: [{ type: "custom", customType: "valid draft" }] }));
			},
		],
	});
	const emit = runtime.extensionRunner.emitBoundary.bind(runtime.extensionRunner);
	vi.spyOn(runtime.extensionRunner, "emitBoundary").mockImplementation(async (...params) => {
		const result = await emit(...params);
		result.entries.push({ type: "context_edit", targetId: "missing", replacement: null });
		return result;
	});
	await expect(runtime.prompt("question")).rejects.toThrow(/missing|invalid context edit/i);
	expect(runtime.sessionManager.getEntries().some(({ type }) => type === "custom" || type === "context_edit")).toBe(
		false,
	);
});

it("drops invalid drafts from an extension boundary handler that throws after mutating them", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("answer")], {
		extensions: [
			(pi) => {
				pi.on("agent_before_settle", (event) => {
					event.entries.push({ type: "custom", customType: "should not commit" });
					event.entries.push({ type: "context_edit", targetId: "missing", replacement: null });
					throw new Error("handler failed after mutating drafts");
				});
			},
		],
	});
	const errors: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "extension_error") errors.push(event.error.error);
	});
	await runtime.prompt("question");
	expect(errors).toContainEqual(expect.stringContaining("Invalid boundary entries"));
	expect(runtime.sessionManager.getEntries().some(({ type }) => type === "custom" || type === "context_edit")).toBe(
		false,
	);
});

it("leaves a branch that holds only metadata without asking for a summary", async () => {
	const { runtime, session, faux } = await fixture([fauxAssistantMessage("first")]);
	await runtime.prompt("one");
	const target = required(session.getLeafId());
	await session.appendLabelChange(target, "mark");
	await session.appendThinkingLevelChange("high");
	expect(session.getLeafId()).not.toBe(target);
	expect(await runtime.navigateTree(target, { summarize: true })).toMatchObject({ cancelled: false });
	expect(session.getLeafId()).toBe(target);
	expect(session.getEntries().some(({ type }) => type === "branch_summary")).toBe(false);
	expect(faux.state.callCount).toBe(1);
});

it("reports a typed branch-summary budget failure without moving the active leaf", async () => {
	const { runtime, faux } = await fixture([fauxAssistantMessage("first"), fauxAssistantMessage("second")], {
		models: [{ id: "small", contextWindow: 2300 }],
		settings: { branchSummary: { reserveTokens: 2400 } },
	});
	await runtime.prompt("one");
	const target = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("two");
	const current = runtime.sessionManager.getLeafId();
	await expect(runtime.navigateTree(target, { summarize: true })).rejects.toBeInstanceOf(BranchSummaryBudgetError);
	expect(runtime.sessionManager.getLeafId()).toBe(current);
	expect(faux.state.callCount).toBe(2);
});

it.each(["initial", "queued"] as const)(
	"settles abort during the %s user finalizer and discards its late result",
	async (kind) => {
		const entered = deferred();
		const release = deferred();
		const providerEntered = deferred();
		const providerRelease = deferred();
		const first = async () => {
			providerEntered.resolve();
			await providerRelease.promise;
			return fauxAssistantMessage("first reply");
		};
		const { runtime, faux } = await fixture([first], {
			extensions: [
				(pi) => {
					pi.on("message_end", async ({ message }) => {
						if (message.role !== "user" || text(message) !== "blocked input") return;
						entered.resolve();
						await release.promise;
						return { message: { ...message, content: "late replacement" } };
					});
				},
			],
		});
		const events: RuntimeEvent[] = [];
		runtime.subscribe((event) => {
			events.push(event);
		});
		const run = runtime.prompt(kind === "initial" ? "blocked input" : "first input");
		if (kind === "queued") {
			await providerEntered.promise;
			await runtime.followUp("blocked input");
			providerRelease.resolve();
		}
		await entered.promise;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let settled = false;
			const abort = runtime.abort().then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(2100);
			expect(settled).toBe(true);
			await Promise.all([abort, run]);
			expect(faux.state.callCount).toBe(kind === "initial" ? 0 : 1);
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "extension_error",
					error: expect.objectContaining({ event: "message_end", error: expect.stringContaining("abort grace") }),
				}),
			);
		} finally {
			vi.useRealTimers();
			release.resolve();
			await run;
		}
		expect(
			runtime.messages.some(
				(message) => message.role === "user" && /blocked input|late replacement/.test(text(message)),
			),
		).toBe(false);
		if (kind === "queued") expect(runtime.getFollowUpMessages()).toEqual(["blocked input"]);
		const started = events.filter(({ type }) => type === "message_start");
		const closed = events.filter(({ type }) => type === "message_end");
		expect(closed).toHaveLength(started.length);
		if (kind === "initial")
			expect(closed).toEqual([
				expect.objectContaining({ message: expect.objectContaining({ role: "system" }) }),
				expect.objectContaining({ uncommitted: true }),
			]);
	},
);

it.each(["before handover", "after handover", "quit"] as const)(
	"settles cancellation %s and releases the retired journal lock",
	async (phase) => {
		const entered = deferred();
		const release = deferred();
		const incomingStarted = vi.fn();
		const { runtime, session } = await fixture([fauxAssistantMessage("saved")], {
			persist: true,
			extensions: [
				(pi) => {
					pi.on("session_start", ({ reason }) => {
						if (reason === "new") incomingStarted();
					});
					if (phase === "before handover") {
						pi.on("session_before_switch", async ({ reason }) => {
							if (reason !== "new") return;
							entered.resolve();
							await release.promise;
							return { cancel: false };
						});
					} else {
						pi.on("session_shutdown", async ({ reason }) => {
							if (reason !== (phase === "quit" ? "quit" : "new")) return;
							pi.appendEntry("before-grace");
							entered.resolve();
							await release.promise;
							pi.appendEntry("after-grace");
						});
					}
				},
			],
		});
		await runtime.prompt("persist old session");
		const path = required(session.getSessionFile());
		const faults: RuntimeEvent[] = [];
		runtime.subscribe((event) => {
			if (event.type === "extension_error") faults.push(event);
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let settled = false;
		const work = (phase === "quit" ? runtime.dispose() : runtime.newSession()).then((result) => {
			settled = true;
			return result;
		});
		try {
			await entered.promise;
			const abort = phase === "quit" ? undefined : runtime.abort();
			await vi.advanceTimersByTimeAsync(2100);
			// Journal I/O is real even while the grace timer is advanced.
			vi.useRealTimers();
			await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
			const result = await work;
			await abort;
			expect(faults).toContainEqual(
				expect.objectContaining({
					error: expect.objectContaining({
						event: phase === "before handover" ? "session_before_switch" : "session_shutdown",
					}),
				}),
			);
			if (phase === "before handover") {
				expect(result).toMatchObject({ cancelled: true });
				expect(runtime.sessionManager).toBe(session);
				await expect(SessionManager.open(path)).rejects.toBeInstanceOf(SessionBusyError);
			} else {
				if (phase === "after handover") {
					expect(result).toMatchObject({ cancelled: false });
					expect(runtime.sessionManager).not.toBe(session);
					expect(incomingStarted).toHaveBeenCalledOnce();
				}
				release.resolve();
				const reopened = await SessionManager.open(path);
				try {
					expect(reopened.getEntries()).toContainEqual(expect.objectContaining({ customType: "before-grace" }));
					expect(reopened.getEntries()).not.toContainEqual(expect.objectContaining({ customType: "after-grace" }));
				} finally {
					await reopened.close();
				}
			}
		} finally {
			vi.useRealTimers();
			release.resolve();
			await work;
		}
	},
);

it.each(["deny", "ask"] as const)("ends a sole rejected PreToolUse %s without a second request", async (decision) => {
	const { runtime, faux } = await fixture(
		[fauxAssistantMessage(fauxToolCall("read", { path: "unreachable" })), fauxAssistantMessage("unexpected")],
		{
			hooks: [
				{
					event: "PreToolUse",
					source: "test",
					timeout_ms: 2000,
					command: `console.log(JSON.stringify({ hook_output: { decision: "${decision}", reason: "blocked by hook" } }))`,
				},
			],
		},
	);
	await runtime.prompt("test");
	expect(faux.state.callCount).toBe(1);
	expect(runtime.messages).toContainEqual(
		expect.objectContaining({
			role: "toolResult",
			isError: true,
			content: [{ type: "text", text: "blocked by hook" }],
		}),
	);
});

it("continues a batch with a terminating hook denial and an executable call", async () => {
	const { runtime, faux } = await fixture(
		[
			fauxAssistantMessage([fauxToolCall("read", { path: "unreachable" }), fauxToolCall("ls", { path: "." })]),
			fauxAssistantMessage("continued"),
		],
		{
			activeTools: ["read", "ls"],
			hooks: [
				{
					event: "PreToolUse",
					source: "test",
					timeout_ms: 2000,
					command: `const { tool_name } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
				if (tool_name === "read") console.log(JSON.stringify({ hook_output: { decision: "deny", reason: "blocked by hook" } }));`,
				},
			],
		},
	);
	await runtime.prompt("test");
	expect(faux.state.callCount).toBe(2);
	expect(runtime.messages.filter(({ role }) => role === "toolResult")).toMatchObject([
		{ toolName: "read", isError: true },
		{ toolName: "ls", isError: false },
	]);
});
