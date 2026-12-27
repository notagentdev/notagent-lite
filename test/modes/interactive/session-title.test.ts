import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	getCurrentTools,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/extensions/index.ts";
import { SessionManager } from "../../../src/session/index.ts";
import { deferred, fixture, required, text } from "../../core/fixture.ts";
import { start } from "./harness.ts";

let stop: AbortController | undefined;
let closed: Promise<number> | undefined;
afterEach(async () => {
	stop?.abort();
	await closed;
	stop = undefined;
	closed = undefined;
});

async function open(...[runtime, options]: Parameters<typeof start>) {
	stop = new AbortController();
	const ui = await start(runtime, { signal: stop.signal, testSessionNaming: true, ...options });
	closed = ui.closed;
	return ui;
}

function script(faux: FauxProviderHandle, title: FauxResponseFactory) {
	const hidden: (SimpleStreamOptions | undefined)[] = [];
	const answer: FauxResponseFactory = (context, options, state, model) => {
		if (text(context.messages[0]).startsWith("Generate a concise, single-line task title")) {
			hidden.push(options);
			return title(context, options, state, model);
		}
		return fauxAssistantMessage("Conversation answer");
	};
	faux.setResponses(Array.from({ length: 8 }, () => answer));
	return hidden;
}

it("shows the fallback in the footer, then persists the generated title as session metadata", async () => {
	const { runtime, session, faux, model, cwd } = await fixture([], {
		persist: true,
		models: [{ id: "reasoning-model", reasoning: true }],
		thinkingLevel: "high",
		streamOptions: { headers: { "x-title-test": "configured" } },
	});
	const release = deferred();
	const hidden = script(faux, async (context, options, state, selected) => {
		expect(state.callCount).toBeGreaterThan(0);
		expect(context.messages.map(({ role }) => role)).toEqual(["user"]);
		expect(getCurrentTools(context.messages)).toEqual([]);
		expect(text(context.messages[0])).toContain("\n\nUser prompt:\nFix the **login** timeout");
		expect(selected.id).toBe(model.id);
		expect(options).toMatchObject({ cacheRetention: "none", headers: { "x-title-test": "configured" } });
		expect(options?.reasoning).toBeUndefined();
		expect(options?.sessionId).toEqual(expect.any(String));
		expect(options?.sessionId).not.toBe(runtime.sessionId);
		await release.promise;
		return fauxAssistantMessage("“Fix login timeout!”");
	});
	const ui = await open(runtime);
	const directory = basename(cwd);
	const titleIs = (title: string) =>
		vi.waitFor(() =>
			expect(ui.terminal.output.findLast((write) => write.startsWith("title "))).toBe(`title ${title} · ${directory}`),
		);
	await titleIs("notagent-lite");
	ui.terminal.enter("Fix the **login** timeout");
	await ui.see(/^ +Fix the login timeout$/m);
	await ui.see("Conversation answer");
	await titleIs("Fix the login timeout");
	expect(runtime.sessionName).toBeUndefined();
	expect(session.getEntries().some(({ type }) => type === "session_info")).toBe(false);
	ui.terminal.enter("Check the tests too");
	await vi.waitFor(() => expect(faux.state.callCount).toBe(3));
	expect(hidden).toHaveLength(1);
	release.resolve();
	await ui.see(/^ +Fix login timeout$/m);
	expect(runtime.sessionName).toBe("Fix login timeout");
	await titleIs("Fix login timeout");
	ui.terminal.enter("/name Renamed by me");
	await titleIs("Renamed by me");
	const journal = await readFile(required(runtime.sessionFile), "utf8");
	expect(journal.split("\n").filter((line) => line.includes('"type":"session_info"'))).toEqual([
		expect.stringContaining('"name":"Fix login timeout"'),
		expect.stringContaining('"name":"Renamed by me"'),
	]);
	expect(journal).not.toContain("Generate a concise");
	await ui.quit();
});

it("keeps the pending title request when the user closes the /name dialog", async () => {
	const { runtime, faux } = await fixture();
	const release = deferred();
	const hidden = script(faux, async () => {
		await release.promise;
		return fauxAssistantMessage("Generated title");
	});
	const ui = await open(runtime);
	ui.terminal.enter("Choose a good name");
	await vi.waitFor(() => expect(hidden).toHaveLength(1));
	await ui.see("Conversation answer");
	ui.terminal.enter("/name");
	await ui.see("Session name");
	ui.terminal.key("\x1b");
	await vi.waitFor(() => expect(ui.screen()).not.toContain("Session name"));
	expect(hidden[0]?.signal?.aborted).toBe(false);
	release.resolve();
	await vi.waitFor(() => expect(runtime.sessionName).toBe("Generated title"));
	await ui.quit();
});

it.each(["slash command", "extension"] as const)(
	"lets a manual name from the %s cancel the pending request",
	async (source) => {
		let extension: ExtensionAPI | undefined;
		const { runtime, session, faux } = await fixture([], {
			extensions: [
				(pi) => {
					extension = pi;
				},
			],
		});
		const release = deferred();
		const hidden = script(faux, async () => {
			await release.promise;
			return fauxAssistantMessage("Late generated title");
		});
		const ui = await open(runtime);
		ui.terminal.enter("Choose a good name");
		await ui.see(/^ +Choose a good name$/m);
		await vi.waitFor(() => expect(hidden).toHaveLength(1));
		if (source === "slash command") ui.terminal.enter("/name Keep my name");
		else required(extension).setSessionName("Keep my name");
		await ui.see(/^ +Keep my name$/m);
		expect(hidden[0]?.signal?.aborted).toBe(true);
		release.resolve();
		await ui.quit();
		expect(session.getEntries().filter(({ type }) => type === "session_info")).toMatchObject([
			{ type: "session_info", name: "Keep my name" },
		]);
	},
);

it.each([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Title failed" }), fauxAssistantMessage("?!")])(
	"saves the fallback when the title call fails or normalizes to empty (%#)",
	async (reply) => {
		const { runtime, session, faux } = await fixture();
		const hidden = script(faux, () => reply);
		const ui = await open(runtime);
		ui.terminal.enter("Fix **that** bug");
		await vi.waitFor(() => expect(runtime.sessionName).toBe("Fix that bug"));
		expect(hidden).toHaveLength(1);
		expect(session.getEntries().filter(({ type }) => type === "session_info")).toMatchObject([
			{ name: "Fix that bug" },
		]);
		await ui.quit();
	},
);

it.each(["disabled", "named"] as const)("sends only the conversation request when naming is %s", async (condition) => {
	const { runtime, faux, settings } = await fixture([fauxAssistantMessage("Conversation answer")]);
	if (condition === "disabled") settings.setAutoSessionName(false);
	else await runtime.setSessionName("Existing title");
	const ui = await open(runtime, { initialMessage: "Find the test failure" });
	await ui.see("Conversation answer");
	expect(faux.state.callCount).toBe(1);
	expect(runtime.sessionTitlePreview).toBeUndefined();
	expect(runtime.sessionName).toBe(condition === "named" ? "Existing title" : undefined);
	await ui.quit();
});

it("neutralizes model escape sequences before displaying or persisting a title", async () => {
	const { runtime, faux } = await fixture();
	script(faux, () => fauxAssistantMessage("\x1b]52;c;UNTRUSTED\x07\x1b[31m“Fix\x00\nlogin!”\x1b[0m"));
	const ui = await open(runtime);
	ui.terminal.enter("Check the login");
	await ui.see(/^ +Fix login$/m);
	expect(runtime.sessionName).toBe("Fix login");
	expect(ui.terminal.output.join("")).not.toContain("UNTRUSTED");
	await ui.quit();
});

it("names a resumed, unnamed session from its next prompt", async () => {
	const { runtime, faux, cwd } = await fixture([], { persist: true });
	const other = SessionManager.create(cwd, cwd);
	await other.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
	await other.close();
	await runtime.switchSession(required(other.getSessionFile()));
	const hidden = script(faux, (context) => {
		expect(text(context.messages[0])).toMatch(/User prompt:\nInvestigate newer issue$/);
		return fauxAssistantMessage("Investigate newer issue");
	});
	const ui = await open(runtime, { initialMessage: "Investigate newer issue" });
	await vi.waitFor(() => expect(runtime.sessionName).toBe("Investigate newer issue"));
	expect(hidden).toHaveLength(1);
	await ui.quit();
});

it.each(["new session", "resume", "fork", "quit"] as const)("aborts an in-flight title on %s", async (action) => {
	const { runtime, session, faux, cwd } = await fixture([], { persist: true });
	const release = deferred();
	const hidden = script(faux, async () => {
		await release.promise;
		return fauxAssistantMessage("Stale title");
	});
	const ui = await open(runtime);
	ui.terminal.enter("Start working");
	await ui.see("Conversation answer");
	await vi.waitFor(() => expect(hidden).toHaveLength(1));
	if (action === "quit") {
		await ui.quit();
	} else if (action === "new session") {
		ui.terminal.enter("/new");
		await vi.waitFor(() => expect(runtime.sessionManager).not.toBe(session));
	} else if (action === "resume") {
		const other = SessionManager.create(cwd, cwd);
		await other.appendMessage({ role: "user", content: "other conversation", timestamp: 1 });
		await other.close();
		await runtime.switchSession(required(other.getSessionFile()));
	} else {
		const user = required(
			session.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user"),
		);
		await runtime.fork(user.id);
	}
	expect(hidden[0]?.signal?.aborted).toBe(true);
	release.resolve();
	expect(runtime.sessionName).toBeUndefined();
	expect(session.getEntries().some(({ type }) => type === "session_info")).toBe(false);
	if (action !== "quit") await ui.quit();
});

it("turns off automatic naming from settings and cancels a pending title", async () => {
	const { runtime, faux, settings } = await fixture();
	const release = deferred();
	const hidden = script(faux, async () => {
		await release.promise;
		return fauxAssistantMessage("Late title");
	});
	const ui = await open(runtime);
	ui.terminal.enter("Name this chat");
	await ui.see(/^ +Name this chat$/m);
	await vi.waitFor(() => expect(hidden).toHaveLength(1));
	ui.terminal.enter("/settings");
	await ui.see("Automatic session names");
	for (let row = 0; row < 4; row++) ui.terminal.key("\x1b[B");
	ui.terminal.key("\r");
	expect(settings.getGlobalSettings()).toMatchObject({ autoSessionName: false });
	expect(hidden[0]?.signal?.aborted).toBe(true);
	ui.terminal.key("\x1b");
	expect(runtime.sessionTitlePreview).toBeUndefined();
	release.resolve();
	ui.terminal.enter("Continue the chat");
	await vi.waitFor(() => expect(faux.state.callCount).toBe(3));
	expect(hidden).toHaveLength(1);
	expect(runtime.sessionName).toBeUndefined();
	await ui.quit();
});

it("keeps slash commands and shell lines out of automatic naming", async () => {
	const { runtime, faux } = await fixture();
	const hidden = script(faux, () => fauxAssistantMessage("Name the conversation"));
	const ui = await open(runtime);
	ui.terminal.enter("/help");
	await ui.see("/help  Show available commands");
	ui.terminal.enter('!console.log("Shell output")');
	await ui.see("Shell output");
	expect(faux.state.callCount).toBe(0);
	expect(runtime.sessionTitlePreview).toBeUndefined();
	ui.terminal.enter("Begin the conversation");
	await vi.waitFor(() => expect(runtime.sessionName).toBe("Name the conversation"));
	expect(hidden).toHaveLength(1);
	await ui.quit();
});

it("retries a transient title failure using the session retry policy without displaying retry notices", async () => {
	const { runtime, faux } = await fixture([], {
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
	});
	let titleCalls = 0;
	const hidden = script(faux, () => {
		titleCalls++;
		return titleCalls === 1
			? fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" })
			: fauxAssistantMessage("Retry background naming");
	});
	const ui = await open(runtime);
	ui.terminal.enter("Try naming on a transient fault");
	await vi.waitFor(() => expect(runtime.sessionName).toBe("Retry background naming"));
	expect(hidden).toHaveLength(2);
	expect(hidden[1]?.sessionId).toBe(hidden[0]?.sessionId);
	expect(ui.screen()).not.toContain("503 Service Unavailable");
	await ui.quit();
});

it("uses the conversation's physical model without invoking a stateful virtual router for the title", async () => {
	const { runtime, model, models, faux } = await fixture([], { models: [{ id: "physical", reasoning: true }] });
	const states: unknown[] = [];
	models.registerVirtualModel({
		provider: model.provider,
		id: "virtual",
		name: "Virtual",
		route: ({ state }) => {
			states.push(state);
			return { model, thinkingLevel: "high", state: states.length };
		},
	});
	await runtime.setModel(required(models.getModel(model.provider, "virtual")));
	const hidden = script(faux, (context, options, state, physical) => {
		expect(context.messages).toHaveLength(1);
		expect(state.callCount).toBeGreaterThan(0);
		expect(physical.id).toBe(model.id);
		expect(options?.reasoning).toBeUndefined();
		return fauxAssistantMessage("Preserve virtual model state");
	});
	const ui = await open(runtime);
	ui.terminal.enter("Use the virtual model");
	await vi.waitFor(() => expect(runtime.sessionName).toBe("Preserve virtual model state"));
	expect(states).toEqual([undefined]);
	expect(hidden).toHaveLength(1);
	ui.terminal.enter("Keep using the virtual model");
	await vi.waitFor(() => expect(faux.state.callCount).toBe(3));
	expect(states).toEqual([undefined, 1]);
	await ui.quit();
});

it("alternates the working title once a second, honors an extension title, and clears the timer as soon as the run settles", async () => {
	const entered = deferred();
	const release = deferred();
	const { runtime, cwd } = await fixture([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("First run complete");
		},
	]);
	const ui = await open(runtime, { testSessionNaming: false });
	const intervals = vi.spyOn(globalThis, "setInterval");
	const clears = vi.spyOn(globalThis, "clearInterval");
	const title = () => ui.terminal.output.findLast((write) => write.startsWith("title "));
	const stem = `notagent-lite · ${basename(cwd)}`;
	try {
		ui.terminal.enter("Long run");
		await entered.promise;
		await vi.waitFor(() => expect(title()).toBe(`title ◐ ${stem}`));
		const index = intervals.mock.calls.findIndex(([, milliseconds]) => milliseconds === 1000);
		const timer: ReturnType<typeof setInterval> = required(intervals.mock.results[index]).value;
		expect(timer.hasRef()).toBe(false);
		await vi.waitFor(() => expect(title()).toBe(`title ◑ ${stem}`), { timeout: 1800 });
		await vi.waitFor(() => expect(title()).toBe(`title ◐ ${stem}`), { timeout: 1800 });
		runtime.extensionRunner.getUIContext().setTitle("Owner\n\u202e override");
		await vi.waitFor(() => expect(title()).toBe("title Owner override"));
		release.resolve();
		await runtime.waitForIdle();
		await vi.waitFor(() => expect(clears).toHaveBeenCalledWith(timer));
		expect(title()).toBe("title Owner override");
		await ui.quit();
		expect(ui.terminal.output.filter((write) => write === "\x1b[23;0t")).toHaveLength(1);
	} finally {
		release.resolve();
		intervals.mockRestore();
		clears.mockRestore();
	}
});

it("removes the working indicator on idle and stops the timer when exiting mid-run", async () => {
	const first = deferred();
	const second = deferred();
	const firstEntered = deferred();
	const secondEntered = deferred();
	const { runtime, cwd } = await fixture([
		async () => {
			firstEntered.resolve();
			await first.promise;
			return fauxAssistantMessage("Finished");
		},
		async () => {
			secondEntered.resolve();
			await second.promise;
			return fauxAssistantMessage("Interrupted");
		},
	]);
	const ui = await open(runtime, { testSessionNaming: false });
	const intervals = vi.spyOn(globalThis, "setInterval");
	const clears = vi.spyOn(globalThis, "clearInterval");
	const stem = `notagent-lite · ${basename(cwd)}`;
	const title = () => ui.terminal.output.findLast((write) => write.startsWith("title "));
	try {
		ui.terminal.enter("First run");
		await firstEntered.promise;
		await vi.waitFor(() => expect(title()).toBe(`title ◐ ${stem}`));
		first.resolve();
		await vi.waitFor(() => expect(title()).toBe(`title ${stem}`));
		ui.terminal.enter("Second run");
		await secondEntered.promise;
		const timers = intervals.mock.calls.flatMap(([, ms], index) =>
			ms === 1000 ? [required(intervals.mock.results[index]).value] : [],
		);
		expect(timers).toHaveLength(2);
		const quitting = ui.quit();
		await vi.waitFor(() => expect(ui.terminal.output).toContain("stop"));
		expect(clears).toHaveBeenCalledWith(timers[1]);
		second.resolve();
		await quitting;
	} finally {
		first.resolve();
		second.resolve();
		intervals.mockRestore();
		clears.mockRestore();
	}
});
