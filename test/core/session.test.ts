import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { SettingsManager } from "../../src/config/index.ts";
import { createSessionRuntime } from "../../src/core/index.ts";
import { ExtensionRunner, loadExtensions } from "../../src/extensions/index.ts";
import { ModelRegistry, ModelRuntime } from "../../src/models/index.ts";
import { ResourceLoader } from "../../src/resources/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { deferred, fixture, required, text } from "./fixture.ts";

it("persists a model and thinking level and restores selection when resuming", async () => {
	const { runtime, models } = await fixture([fauxAssistantMessage("answer")], {
		persist: true,
		models: [{ id: "first" }, { id: "reasoning", reasoning: true }],
	});
	const model = required(models.getModel("runtime-test", "reasoning"));
	await runtime.setModel(model);
	await runtime.setThinkingLevel("high");
	await runtime.prompt("save");
	const path = required(runtime.sessionFile);
	expect(runtime.sessionManager.getEntries().map(({ type }) => type)).toEqual([
		"model_change",
		"thinking_level_change",
		"thinking_level_change",
		"message",
		"message",
		"message",
	]);
	expect(await runtime.newSession()).toEqual({ cancelled: false });
	expect(runtime.model?.id).toBe("first");
	expect(await runtime.switchSession(path)).toEqual({ cancelled: false });
	expect(runtime.model?.id).toBe("reasoning");
	expect(runtime.thinkingLevel).toBe("high");
});

it.each([
	{ name: "resolves the startup model in the new provider registration", modelId: "start" },
	{ name: "leaves the model unset when the startup model disappears", modelId: "other" },
])("$name after creating a new session", async ({ modelId }) => {
	const { cwd, shell } = await fixture();
	const provider = "extension-test";
	const original = fauxProvider({ provider, models: [{ id: "start" }] });
	const replacement = fauxProvider({ provider, models: [{ id: modelId }] });
	original.setResponses([fauxAssistantMessage("original reply")]);
	replacement.setResponses([fauxAssistantMessage("replacement reply")]);
	const build = async (session: SessionManager, faux: typeof original) => {
		const models = await ModelRuntime.create();
		const { extensions, runtime, errors } = await loadExtensions([], {
			cwd,
			inlineExtensions: [(pi) => pi.registerProvider(faux.provider)],
			codingAgentEntry: fileURLToPath(new URL("../../src/core/index.ts", import.meta.url)),
		});
		expect(errors).toEqual([]);
		return {
			models,
			extensions: new ExtensionRunner(extensions, runtime, cwd, session, new ModelRegistry(models)),
			resources: new ResourceLoader({ cwd, agentDir: cwd }),
			settings: SettingsManager.inMemory({ defaultProvider: provider, defaultModel: modelId }),
			shell,
		};
	};
	const session = SessionManager.inMemory(cwd);
	const model = original.getModel();
	const runtime = await createSessionRuntime({
		...(await build(session, original)),
		session,
		model,
		buildGeneration: (next) => build(next, replacement),
	});
	try {
		await runtime.prompt("first");
		expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", api: model.api, stopReason: "stop" });
		expect(await runtime.newSession()).toEqual({ cancelled: false });
		if (modelId !== model.id) {
			expect(runtime.model).toBeUndefined();
			await expect(runtime.prompt("second")).rejects.toThrow("No model selected");
			return;
		}
		const api = replacement.getModel().api;
		expect(api).not.toBe(model.api);
		await runtime.prompt("second");
		expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", api, stopReason: "stop" });
		expect(replacement.state.callCount).toBe(1);
	} finally {
		await runtime.dispose();
	}
});

it.each([
	{ settings: {}, level: "medium" },
	{ settings: { defaultThinkingLevel: "high" as const }, level: "high" },
])("selects $level when a reasoning model is the first active model", async ({ settings, level }) => {
	const { runtime, model, session } = await fixture([], {
		model: undefined,
		models: [{ id: "reasoning", reasoning: true }],
		settings,
	});
	const levels: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "thinking_level_changed") levels.push(event.level);
	});
	expect(runtime.model).toBeUndefined();
	expect(runtime.thinkingLevel).toBe("off");
	await runtime.setModel(model);
	expect(runtime.thinkingLevel).toBe(level);
	expect(session.getEntries()).toMatchObject([
		{ type: "model_change", modelId: model.id },
		{ type: "thinking_level_change", thinkingLevel: level },
	]);
	expect(levels).toEqual([level]);
});

it("uses the target model's saved level ahead of an active reasoning level and the default", async () => {
	const { runtime, models } = await fixture([], {
		models: [
			{ id: "start", reasoning: true },
			{ id: "target", reasoning: true },
		],
		thinkingLevel: "high",
		settings: { defaultThinkingLevel: "low", modelThinkingLevels: { "runtime-test/target": "medium" } },
	});
	await runtime.setModel(required(models.getModel("runtime-test", "target")));
	expect(runtime.thinkingLevel).toBe("medium");
});

it("carries high across reasoning models and clamps it to the levels supported by the target model", async () => {
	const { runtime, faux, session } = await fixture([], {
		models: [
			{ id: "start", reasoning: true },
			{ id: "target", reasoning: true },
			{ id: "limited", reasoning: true },
		],
		thinkingLevel: "high",
	});
	const levels: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "thinking_level_changed") levels.push(event.level);
	});
	await runtime.setModel(required(faux.getModel("target")));
	expect(runtime.thinkingLevel).toBe("high");
	const limited = required(faux.getModel("limited"));
	await runtime.setModel({ ...limited, thinkingLevelMap: { high: null } });
	expect(runtime.thinkingLevel).toBe("medium");
	expect(session.getEntries().filter(({ type }) => type === "thinking_level_change")).toMatchObject([
		{ thinkingLevel: "medium" },
	]);
	expect(levels).toEqual(["medium"]);
});

it.each([
	{
		settings: { modelThinkingLevels: { "runtime-test/target": "low" as const }, defaultThinkingLevel: "high" as const },
		level: "low",
	},
	{ settings: { defaultThinkingLevel: "high" as const }, level: "high" },
	{ settings: {}, level: "medium" },
])("uses $level after switching through a model without reasoning", async ({ settings, level }) => {
	const { runtime, models } = await fixture([], {
		models: [{ id: "start", reasoning: true }, { id: "plain" }, { id: "target", reasoning: true }],
		thinkingLevel: "high",
		settings,
	});
	await runtime.setModel(required(models.getModel("runtime-test", "plain")));
	expect(runtime.thinkingLevel).toBe("off");
	await runtime.setModel(required(models.getModel("runtime-test", "target")));
	expect(runtime.thinkingLevel).toBe(level);
});

it("prefers the thinking level requested by a scoped model entry when cycling models", async () => {
	const { runtime, model, models } = await fixture([], {
		models: [
			{ id: "start", reasoning: true },
			{ id: "target", reasoning: true },
		],
		thinkingLevel: "medium",
		settings: { defaultThinkingLevel: "high", modelThinkingLevels: { "runtime-test/target": "low" } },
	});
	const target = required(models.getModel("runtime-test", "target"));
	runtime.setScopedModels([{ model }, { model: target, thinkingLevel: "minimal" }]);
	await expect(runtime.cycleModel()).resolves.toEqual({ model: target, thinkingLevel: "minimal", isScoped: true });
});

it("carries a deliberately selected off level and clamps it when the target requires reasoning", async () => {
	const { runtime, faux } = await fixture([], {
		models: [
			{ id: "start", reasoning: true },
			{ id: "target", reasoning: true },
			{ id: "required", reasoning: true },
		],
		settings: { defaultThinkingLevel: "high" },
	});
	await runtime.setThinkingLevel("off");
	await runtime.setModel(required(faux.getModel("target")));
	expect(runtime.thinkingLevel).toBe("off");
	const target = required(faux.getModel("required"));
	await runtime.setModel({ ...target, thinkingLevelMap: { off: null } });
	expect(runtime.thinkingLevel).toBe("minimal");
});

it("keeps the current level when reselecting the active model after its saved level changes", async () => {
	const { runtime, faux, session, settings } = await fixture([], { models: [{ id: "reasoning", reasoning: true }] });
	const model = faux.getModel();
	await runtime.setThinkingLevel("high");
	settings.setModelThinkingLevel(model.provider, model.id, "low");
	const events: string[] = [];
	runtime.subscribe((event) => {
		if (event.type === "thinking_level_changed") events.push(event.level);
	});
	await runtime.setModel({ ...model });
	expect(runtime.thinkingLevel).toBe("high");
	expect(session.getEntries().filter(({ type }) => type === "thinking_level_change")).toMatchObject([
		{ thinkingLevel: "high" },
	]);
	expect(events).toEqual([]);
});

it("uses the default reasoning level in a new session after starting without a model", async () => {
	const { runtime, model, settings } = await fixture([], {
		model: undefined,
		thinkingLevel: "off",
		models: [{ id: "reasoning", reasoning: true }],
	});
	expect(runtime.model).toBeUndefined();
	settings.setDefaultProvider(model.provider);
	settings.setDefaultModel(model.id);
	expect(await runtime.newSession()).toEqual({ cancelled: false });
	expect(runtime.model?.id).toBe(model.id);
	expect(runtime.thinkingLevel).toBe("medium");
});

it("keeps the startup thinking level in new sessions and a stored level on resume", async () => {
	const { runtime } = await fixture([], {
		persist: true,
		models: [{ id: "reasoning", reasoning: true }],
		thinkingLevel: "high",
	});
	expect(runtime.thinkingLevel).toBe("high");
	await runtime.setThinkingLevel("low");
	await runtime.sessionManager.appendMessage({ role: "user", content: "Earlier session", timestamp: 1 });
	const path = required(runtime.sessionFile);
	expect(await runtime.newSession()).toEqual({ cancelled: false });
	expect(runtime.thinkingLevel).toBe("high");
	expect(await runtime.switchSession(path)).toEqual({ cancelled: false });
	expect(runtime.thinkingLevel).toBe("low");
});

it("uses the restored model's saved level when the branch records no thinking level", async () => {
	const { runtime, model, session } = await fixture([], {
		persist: true,
		models: [
			{ id: "start", reasoning: true },
			{ id: "restored", reasoning: true },
		],
		thinkingLevel: "high",
		settings: { defaultThinkingLevel: "minimal", modelThinkingLevels: { "runtime-test/restored": "low" } },
	});
	expect(runtime.thinkingLevel).toBe("high");
	await session.appendModelChange(model.provider, "restored");
	await session.appendMessage({ role: "user", content: "Earlier session", timestamp: 1 });
	const path = required(runtime.sessionFile);
	expect(await runtime.newSession()).toEqual({ cancelled: false });
	expect(runtime.thinkingLevel).toBe("high");
	expect(await runtime.switchSession(path)).toEqual({ cancelled: false });
	expect(runtime.model?.id).toBe("restored");
	expect(runtime.thinkingLevel).toBe("low");
	expect(runtime.sessionManager.getEntries().map(({ type }) => type)).toEqual(["model_change", "message"]);
});

it("CORE-17 leaves the active leaf intact when abort arrives during a tree policy", async () => {
	const started = deferred();
	const release = deferred();
	const { runtime } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")], {
		extensions: [
			(pi) => {
				pi.on("session_before_tree", async () => {
					started.resolve();
					await release.promise;
					return { summary: { summary: "extension summary" } };
				});
			},
		],
	});
	await runtime.prompt("first");
	const target = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("second");
	const leaf = runtime.sessionManager.getLeafId();
	const navigating = runtime.navigateTree(target);
	await started.promise;
	const abort = runtime.abort();
	release.resolve();
	await expect(navigating).resolves.toEqual({ cancelled: true, aborted: true });
	await abort;
	expect(runtime.sessionManager.getLeafId()).toBe(leaf);
	expect(runtime.sessionManager.getEntries().some(({ type }) => type === "branch_summary")).toBe(false);
});

it("CORE-21 does not reopen an active session file before its run has written the final leaf", async () => {
	const reached = deferred();
	const release = deferred();
	const { runtime } = await fixture(
		[
			async () => {
				reached.resolve();
				await release.promise;
				return fauxAssistantMessage("latest");
			},
		],
		{ persist: true },
	);
	const session = runtime.sessionManager;
	const run = runtime.prompt("prompt");
	await reached.promise;
	expect(await runtime.switchSession(required(runtime.sessionFile))).toEqual({ cancelled: false });
	expect(runtime.sessionManager).toBe(session);
	release.resolve();
	await run;
	const latest = runtime.messages.at(-1);
	expect(latest?.role === "assistant" ? text(latest) : undefined).toBe("latest");
});

it("CORE-22 leaves the outgoing runtime bound and usable when reload staging fails", async () => {
	const { runtime, faux } = await fixture([fauxAssistantMessage("after failure")], {
		buildGeneration: async () => {
			throw new Error("new generation failed to build");
		},
	});
	const runner = runtime.extensionRunner;
	const context = runner.createContext();
	const id = runtime.sessionId;
	await expect(runtime.reload()).rejects.toThrow("new generation failed to build");
	expect(runtime.extensionRunner).toBe(runner);
	expect(context.sessionManager.getSessionId()).toBe(id);
	await runtime.prompt("still working");
	expect(faux.state.callCount).toBe(1);
});

it("stages a fork, exposes the replacement to withSession and invalidates retained contexts", async () => {
	const order: string[] = [];
	const { runtime } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")], {
		persist: true,
		extensions: [
			(pi) => {
				pi.on("session_start", ({ reason }) => {
					order.push(`start ${reason}`);
				});
				pi.on("session_shutdown", ({ reason }) => {
					order.push(`shutdown ${reason}`);
				});
			},
		],
	});
	await runtime.prompt("first");
	const at = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("second");
	const source = runtime.sessionManager;
	const context = runtime.extensionRunner.createContext();
	const originalLeaf = source.getLeafId();
	await expect(
		runtime.fork(at, {
			position: "at",
			async withSession(ctx) {
				expect(ctx.sessionManager.getBranch().at(-1)?.id).toBe(at);
				order.push("withSession");
			},
		}),
	).resolves.toEqual({ cancelled: false });
	expect(runtime.sessionManager).not.toBe(source);
	expect(source.getLeafId()).toBe(originalLeaf);
	expect(runtime.sessionManager.getLeafId()).toBe(at);
	expect(() => context.getSystemPrompt()).toThrow(/stale/);
	expect(order).toEqual(["start startup", "shutdown fork", "start fork", "withSession"]);
});

it("honors switch, fork and tree vetoes without changing the journal generation or leaf", async () => {
	const { runtime } = await fixture([fauxAssistantMessage("answer")], {
		extensions: [
			(pi) => {
				pi.on("session_before_switch", () => ({ cancel: true }));
				pi.on("session_before_fork", () => ({ cancel: true }));
				pi.on("session_before_tree", () => ({ cancel: true }));
			},
		],
	});
	await runtime.prompt("held");
	const session = runtime.sessionManager;
	const leaf = required(session.getLeafId());
	expect(await runtime.newSession()).toEqual({ cancelled: true });
	expect(await runtime.switchSession("vetoed-file")).toEqual({ cancelled: true });
	expect(await runtime.fork(leaf)).toEqual({ cancelled: true });
	expect(await runtime.navigateTree(leaf)).toMatchObject({ cancelled: true });
	expect(runtime.sessionManager).toBe(session);
	expect(session.getLeafId()).toBe(leaf);
});

it("commits a branch summary at the target and reports it after the leaf moves", async () => {
	const events: string[] = [];
	const { runtime } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")], {
		extensions: [
			(pi) => {
				pi.on("session_before_tree", () => ({ summary: { summary: "summary from extension" }, label: "checkpoint" }));
				pi.on("session_tree", (event) => {
					events.push(event.newLeafId ?? "root");
				});
			},
		],
	});
	await runtime.prompt("first");
	const target = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("second");
	const result = await runtime.navigateTree(target, { summarize: true });
	expect(result).toMatchObject({
		cancelled: false,
		summaryEntry: { parentId: target, summary: "summary from extension" },
	});
	expect(events).toEqual([runtime.sessionManager.getLeafId()]);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "branchSummary", summary: "summary from extension" });
});

it("switches resource contributions and lets replacement startup handlers append custom messages", async () => {
	const discovered: string[] = [];
	const { runtime } = await fixture([], {
		extensions: [
			(pi) => {
				pi.on("resources_discover", async ({ cwd, reason }) => {
					const { writeFile } = await import("node:fs/promises");
					const { join } = await import("node:path");
					const path = join(cwd, "extension-prompt.md");
					await writeFile(path, "Extension prompt content");
					discovered.push(reason);
					return { promptPaths: [path] };
				});
				pi.on("session_start", ({ reason }) => {
					pi.sendMessage({ customType: "welcome", content: reason, display: true });
				});
			},
		],
	});
	const written = deferred();
	runtime.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "custom" && event.message.content === "new")
			written.resolve();
	});
	expect(runtime.promptTemplates.map(({ name }) => name)).toContain("extension-prompt");
	await runtime.newSession();
	await written.promise;
	expect(runtime.sessionManager.getEntries()).toContainEqual(
		expect.objectContaining({ type: "custom_message", content: "new" }),
	);
	await runtime.reload();
	expect(runtime.promptTemplates.map(({ name }) => name)).toContain("extension-prompt");
	expect(discovered).toEqual(["startup", "startup", "reload"]);
});

it("repairs an incomplete persisted tool exchange before admitting a new user message", async () => {
	const { runtime, session, faux, model } = await fixture([fauxAssistantMessage("recovered")], { payload: true });
	await session.appendMessage({ role: "user", content: "previous turn", timestamp: 1 });
	const { fauxToolCall } = await import("@earendil-works/pi-ai");
	await session.appendMessage({
		...fauxAssistantMessage(fauxToolCall("read", { path: "old" }, { id: "interrupted" })),
		api: model.api,
		model: model.id,
		provider: model.provider,
	});
	await runtime.prompt("new input");
	expect(faux.state.callCount).toBe(1);
	expect(session.pendingToolCalls()).toEqual([]);
	expect(runtime.messages.map(({ role }) => role)).toEqual([
		"user",
		"assistant",
		"toolResult",
		"system",
		"user",
		"assistant",
	]);
	expect(runtime.messages[2]).toMatchObject({ role: "toolResult", toolCallId: "interrupted", isError: true });
});
