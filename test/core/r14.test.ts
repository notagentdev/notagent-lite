import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	collapseSystemMessages,
	fauxAssistantMessage,
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	normalizeContext,
	type SystemMessage,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { expect, it } from "vitest";
import { createCodemodeExtension } from "../../src/codemode/index.ts";
import { estimateRequestTokens } from "../../src/compaction/index.ts";
import { SessionFoldIndex } from "../../src/core/fold-index.ts";
import { FOLD_REMINDER_TYPE } from "../../src/fold/index.ts";
import { keepsSystemMessagesInPlace } from "../../src/models/index.ts";
import { estimateTokens, SessionManager } from "../../src/session/index.ts";
import { fixture, required, text } from "./fixture.ts";

it.each([false, true])(
	"does not compact in 14 runs with a superseded per-run section and context handler %s",
	async (handler) => {
		let run = 0;
		const attempts: number[] = [];
		const { runtime, session, payloads } = await fixture(
			Array.from({ length: 30 }, () => fauxAssistantMessage("ok")),
			{
				models: [{ id: "m", contextWindow: 40_000 }],
				settings: { compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 2_000 } },
				collapsingAdapter: true,
				extensions: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							event.systemPromptOptions.sections.status = `run ${run} ${"x".repeat(8_000)}`;
						});
						pi.on("session_before_compact", () => {
							attempts.push(run);
							return { cancel: true };
						});
						if (handler) pi.on("context_with_system", () => undefined);
					},
				],
			},
		);
		for (run = 0; run < 14; run++) await runtime.prompt(`turn ${run} ${"y".repeat(4_000)}`);
		expect(attempts).toEqual([]);
		const final = required(payloads.at(-1));
		expect(final.filter(({ role }) => role === "system")).toHaveLength(1);
		expect(getSystemMessageText(required(getCurrentSystemMessage(final)))).toContain("run 13");
		const { messages } = session.getProjectionView();
		const beforeReply = messages.slice(0, -1);
		expect(estimateRequestTokens({ messages: beforeReply })).toBe(estimateRequestTokens({ messages: final }));
		console.log(
			"R14-01 handler",
			handler,
			"compactions",
			attempts.length,
			"final estimate",
			estimateRequestTokens({ messages: final }),
		);
	},
);

it("estimates the collapsed head or the in-place patches according to the adapter", () => {
	const tool = { name: "lookup", description: "ab".repeat(99), parameters: { type: "object" } };
	const messages = [
		{
			role: "system",
			content: "begin",
			sections: { status: "a".repeat(500), remove: "short" },
			toolsAdded: [tool],
			timestamp: 1,
		},
		{ role: "user", content: "test", timestamp: 2 },
		{
			role: "system",
			content: "tail",
			sections: { status: "b".repeat(200), remove: null },
			toolsAdded: [{ ...tool, description: "new" }],
			toolsRemoved: [{ name: tool.name }],
			timestamp: 3,
		},
	] satisfies Parameters<typeof collapseSystemMessages>[0]["messages"];
	const collapsed = collapseSystemMessages(normalizeContext({ messages })).messages.reduce(
		(sum, message) => sum + estimateTokens(message),
		0,
	);
	const inPlace = messages.reduce((sum, message) => sum + estimateTokens(message), 0);
	const model = getBuiltinModel("anthropic", "claude-sonnet-4-6");
	expect(estimateRequestTokens({ messages }, keepsSystemMessagesInPlace(model))).toBe(collapsed);
	expect(
		estimateRequestTokens(
			{ messages },
			keepsSystemMessagesInPlace({
				...model,
				compat: { ...model.compat, supportsMidConvoSystemMessages: true },
			}),
		),
	).toBe(inPlace);
	expect(inPlace).toBeGreaterThan(collapsed);
	for (const api of ["google-generative-ai", "google-vertex", "bedrock-converse-stream"])
		expect(keepsSystemMessagesInPlace({ api, compat: { supportsMidConvoSystemMessages: true } })).toBe(false);
	expect(keepsSystemMessagesInPlace({ api: "pi-messages" })).toBe(true);
});

function reportedAssistant(content: string) {
	const message = fauxAssistantMessage(content);
	return { ...message, usage: { ...message.usage, input: 100_000, output: 10, totalTokens: 100_010 } };
}

it("keeps provider usage when codemode only hides direct declarations", async () => {
	const { runtime, session, payloads } = await fixture([fauxAssistantMessage("done")], {
		payload: true,
		activeTools: ["read", "codemode"],
		extensions: [createCodemodeExtension({ mode: "only" })],
	});
	await runtime.prompt("first");
	expect(getCurrentTools(required(payloads[0])).map(({ name }) => name)).toEqual(["codemode"]);
	await session.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
	await session.appendMessage(reportedAssistant("done"));
	expect(runtime.getContextUsage()?.tokens).toBe(100_010);
});

it("keeps provider usage while a forced prompt is active", async () => {
	const { runtime, payloads } = await fixture([fauxAssistantMessage("done")], {
		payload: true,
		extensions: [
			(pi) => {
				pi.on("before_agent_start", () => ({ systemPrompt: "forced prompt" }));
				pi.on("message_end", ({ message }) =>
					message.role === "assistant" ? { message: { ...message, usage: reportedAssistant("").usage } } : undefined,
				);
			},
		],
	});
	let measured: number | null | undefined;
	let prompt: string | undefined;
	const stop = runtime.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			measured = runtime.getContextUsage()?.tokens;
			prompt = runtime.systemPrompt;
		}
	});
	await runtime.prompt("first");
	stop();
	expect(payloads[0]?.[0]).toMatchObject({ role: "system", content: "forced prompt" });
	expect(prompt).toBe("forced prompt");
	expect(measured).toBe(100_010);
});

it("uses provider usage for reminders even when a handler trims the conversation", async () => {
	const { runtime, session, payloads } = await fixture([fauxAssistantMessage("done")], {
		models: [{ id: "reminder", contextWindow: 20_000 }],
		folding: true,
		payload: true,
		extensions: [
			(pi) => {
				pi.on("context_with_system", ({ messages }) => ({
					messages: messages.filter(
						(message, index) =>
							message.role === "system" ||
							index === messages.length - 1 ||
							(message.role === "custom" && message.customType === FOLD_REMINDER_TYPE),
					),
				}));
			},
		],
	});
	for (let i = 0; i < 2; i++) {
		await session.appendMessage({ role: "user", content: "previous question", timestamp: Date.now() });
		await session.appendMessage(reportedAssistant("evidence ".repeat(3000)));
	}
	await runtime.prompt("next");
	const sent = required(payloads[0]);
	expect(estimateRequestTokens({ messages: sent })).toBeLessThan(5000);
	expect(sent.map(text).join("\n")).toContain("[Context reminder:");
});

it("reports the collapsed prompt in the adapter's order after a project section appears", async () => {
	let extensionPrompt: string | undefined;
	const { runtime, payloads, cwd } = await fixture([fauxAssistantMessage("a"), fauxAssistantMessage("b")], {
		collapsingAdapter: true,
		extensions: [
			(pi) => {
				pi.on("before_provider_request", (event, ctx) => {
					extensionPrompt = ctx.getSystemPrompt();
				});
			},
		],
	});
	await runtime.prompt("first");
	await writeFile(join(cwd, "AGENTS.md"), "Be nice.");
	await runtime.reload();
	await runtime.prompt("second");
	const sent = getSystemMessageText(required(getCurrentSystemMessage(required(payloads[1]))));
	expect(sent).toContain("Be nice.");
	expect(sent.indexOf("<project_context>")).toBeGreaterThan(sent.indexOf("<cwd>"));
	expect(runtime.systemPrompt).toBe(sent);
	expect(extensionPrompt).toBe(sent);
});

it("commits a system message replacement and replays its text and tool changes", async () => {
	const replacement: Partial<SystemMessage> = {
		content: "Extension text",
		sections: { fixture: "Replacement section" },
		toolsAdded: [
			{ name: "extension_declaration", description: "Replacement declaration", parameters: { type: "object" } },
		],
	};
	let replacements = 0;
	const { runtime, session, payloads } = await fixture([fauxAssistantMessage("done"), fauxAssistantMessage("again")], {
		payload: true,
		extensions: [
			(pi) => {
				pi.on("message_end", ({ message }) => {
					if (message.role !== "system" || replacements++) return;
					return { message: { ...message, ...replacement } };
				});
			},
		],
	});
	await runtime.prompt("first");
	await runtime.prompt("second");
	const system = session.getProjectionView().messages.filter(({ role }) => role === "system");
	expect(system).toHaveLength(1);
	expect(system[0]).toMatchObject(replacement);
	expect(payloads[0]?.[0]).toMatchObject(replacement);
	expect(payloads[1]?.[0]).toMatchObject(replacement);
	expect(runtime.systemPrompt).toBe("Extension text\n\nReplacement section");
});

it("counts the collapsed system head once in fold analysis and keeps it ahead of the fold tail", async () => {
	const session = SessionManager.inMemory();
	const first = {
		role: "system",
		content: "",
		sections: { status: "large ".repeat(1000) },
		timestamp: 1,
	} satisfies SystemMessage;
	const patch = { role: "system", content: "", sections: { status: "new" }, timestamp: 3 } satisfies SystemMessage;
	await session.appendMessage(first);
	const user = { role: "user", content: "question", timestamp: 2 } as const;
	await session.appendMessage(user);
	await session.appendMessage(patch);
	const index = new SessionFoldIndex(session);
	const { messages } = session.getProjectionView();
	index.setSystemProjection(new Set(), false);
	const analysis = index.analysis();
	expect(analysis.rawTokens(0, 2)).toBe(estimateRequestTokens({ messages }));
	expect(analysis.contextFrom(1)).toBe(estimateTokens(user));
	index.setSystemProjection(new Set(), true);
	expect(analysis.rawTokens(0, 2)).toBe(estimateRequestTokens({ messages }, true));
	index.setSystemProjection(new Set(), false, 34);
	expect(analysis.rawTokens(0, 2)).toBe(estimateTokens(user) + 34);
	expect(analysis.contextFrom(1)).toBe(estimateTokens(user));
	await session.close();
});
