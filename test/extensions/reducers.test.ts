import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { type CompactionPreparation, DEFAULT_COMPACTION_SETTINGS } from "../../src/compaction/index.ts";
import {
	createNoopUI,
	type ExtensionError,
	type ExtensionFactory,
	type ExtensionRunner,
	emitProjectTrustEvent,
	emitSessionShutdownEvent,
	isToolCallEventType,
	loadExtensions,
	type SessionBoundaryDraft,
} from "../../src/extensions/index.ts";
import { bindHost, codingAgentEntry } from "./host-fixture.ts";

const cwd = process.cwd();
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const signal = new AbortController().signal;

async function load(...inlineExtensions: ExtensionFactory[]) {
	return loadExtensions([], { cwd, codingAgentEntry, inlineExtensions });
}

async function host(...extensions: ExtensionFactory[]) {
	const loaded = await load(...extensions);
	expect(loaded.errors).toEqual([]);
	const runner = await bindHost(loaded, cwd);
	const errors: ExtensionError[] = [];
	runner.onError((error) => errors.push(error));
	return { runner, errors };
}

it("notifies in extension and registration order from the emission snapshot and isolates errors", async () => {
	const trace: string[] = [];
	const { runner, errors } = await host(
		(pi) => {
			const remove = pi.on("agent_start", () => {
				trace.push("second");
			});
			pi.on("agent_start", async () => {
				trace.push("third");
				remove();
				pi.on("agent_start", () => {
					trace.push("late");
				});
				throw new Error("observer failed");
			});
		},
		(pi) => {
			pi.on("agent_start", () => {
				trace.push("other extension");
			});
		},
	);
	await runner.emit({ type: "agent_start" });
	await runner.emit({ type: "agent_start" });
	expect(trace).toEqual(["second", "third", "other extension", "third", "late", "other extension"]);
	expect(errors.map(({ extensionPath, event, error }) => [extensionPath, event, error])).toEqual([
		["<inline:1>", "agent_start", "observer failed"],
		["<inline:1>", "agent_start", "observer failed"],
	]);
	expect(await emitSessionShutdownEvent(runner, { type: "session_shutdown", reason: "quit" })).toBe(false);
});

it("takes the first decisive trust result, leaving void, undecided and throwing handlers behind", async () => {
	const later = vi.fn();
	const loaded = await load((pi) => {
		pi.on("project_trust", () => ({ trusted: "undecided" }));
		pi.on("project_trust", () => {
			throw new Error("trust failure");
		});
		pi.on("project_trust", (event, ctx) => ({ trusted: event.cwd === ctx.cwd ? "yes" : "no", remember: true }));
		pi.on("project_trust", later);
	});
	const context = { cwd, mode: "print", hasUI: false, ui: createNoopUI() } as const;
	const result = await emitProjectTrustEvent(loaded, { type: "project_trust", cwd }, context);
	expect(result.result).toEqual({ trusted: "yes", remember: true });
	expect(result.errors).toMatchObject([
		{ extensionPath: "<inline:1>", event: "project_trust", error: "trust failure" },
	]);
	expect(later).not.toHaveBeenCalled();
});

it("concatenates resource paths by extension with source attribution after handler failures", async () => {
	const { runner, errors } = await host(
		(pi) => {
			pi.on("resources_discover", () => ({ skillPaths: ["one"], themePaths: ["theme"] }));
			pi.on("resources_discover", () => {
				throw new Error("resource failure");
			});
		},
		(pi) => {
			pi.on("resources_discover", () => ({ skillPaths: ["two"], promptPaths: ["prompt"] }));
		},
	);
	expect(await runner.emitResourcesDiscover(cwd, "reload")).toEqual({
		skillPaths: [
			{ path: "one", extensionPath: "<inline:1>" },
			{ path: "two", extensionPath: "<inline:2>" },
		],
		promptPaths: [{ path: "prompt", extensionPath: "<inline:2>" }],
		themePaths: [{ path: "theme", extensionPath: "<inline:1>" }],
	});
	expect(errors).toMatchObject([{ event: "resources_discover", error: "resource failure" }]);
});

it("vetoes switch and fork on first cancellation and preserves fork restore decisions", async () => {
	const never = vi.fn();
	const { runner, errors } = await host(
		(pi) => {
			pi.on("session_before_switch", () => {
				throw new Error("switch error");
			});
			pi.on("session_before_switch", () => ({ cancel: false }));
			pi.on("session_before_fork", () => ({ skipConversationRestore: true }));
		},
		(pi) => {
			pi.on("session_before_switch", () => ({ cancel: true }));
			pi.on("session_before_switch", never);
			pi.on("session_before_fork", () => ({ cancel: true }));
			pi.on("session_before_fork", never);
		},
	);
	expect(await runner.emit({ type: "session_before_switch", reason: "resume" })).toEqual({ cancel: true });
	expect(await runner.emit({ type: "session_before_fork", entryId: "entry", position: "at" })).toEqual({
		cancel: true,
		skipConversationRestore: true,
	});
	expect(errors).toMatchObject([{ event: "session_before_switch", error: "switch error" }]);
	expect(never).not.toHaveBeenCalled();
});

it("composes independent tree and compaction fields without losing earlier decisions", async () => {
	const compaction = { summary: "summary", firstKeptEntryId: "entry", tokensBefore: 100 };
	const { runner } = await host(
		(pi) => {
			pi.on("session_before_compact", () => ({ compaction }));
			pi.on("session_before_tree", () => ({ summary: { summary: "tree" }, label: "original" }));
		},
		(pi) => {
			pi.on("session_before_compact", () => ({ cancel: false }));
			pi.on("session_before_tree", () => ({ label: "replacement", replaceInstructions: false }));
			pi.on("session_before_tree", () => ({ customInstructions: "additional" }));
		},
	);
	expect(
		await runner.emit({
			type: "session_before_compact",
			preparation: makePreparation(),
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal,
		}),
	).toEqual({ cancel: false, compaction });
	expect(
		await runner.emit({
			type: "session_before_tree",
			signal,
			preparation: {
				targetId: "target",
				oldLeafId: null,
				commonAncestorId: null,
				entriesToSummarize: [],
				userWantsSummary: true,
			},
		}),
	).toEqual({
		summary: { summary: "tree" },
		label: "replacement",
		replaceInstructions: false,
		customInstructions: "additional",
	});
});

function makePreparation(): CompactionPreparation {
	return {
		firstKeptEntryId: "entry",
		messagesToSummarize: [],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 100,
		settings: DEFAULT_COMPACTION_SETTINGS,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
	};
}

it("chains input text and retained images before a handler consumes the prompt", async () => {
	const handled = vi.fn();
	const image: ImageContent = { type: "image", data: "YQ==", mimeType: "image/png" };
	const { runner } = await host((pi) => {
		pi.on("input", ({ text }) => ({ action: "transform", text: text.toUpperCase() }));
		pi.on("input", ({ text, images, streamingBehavior }) => {
			expect(images).toEqual([image]);
			expect(streamingBehavior).toBe("steer");
			return { action: "transform", text: `${text}!` };
		});
		pi.on("input", ({ text }) => (text === "STOP!" ? { action: "handled" } : { action: "continue" }));
		pi.on("input", ({ text }) => {
			handled(text);
		});
	});
	expect(await runner.emitInput("go", [image], "rpc", "steer")).toEqual({
		action: "transform",
		text: "GO!",
		images: [image],
	});
	expect(await runner.emitInput("stop", [image], "rpc", "steer")).toEqual({ action: "handled" });
	expect(handled.mock.calls).toEqual([["GO!"]]);
});

it("collects before-agent messages while options and forced prompts remain live", async () => {
	const seen: string[] = [];
	const { runner } = await host((pi) => {
		pi.on("before_agent_start", (event, ctx) => {
			event.systemPromptOptions.sections.test = "first update";
			seen.push(ctx.getSystemPrompt());
			return { message: { customType: "one", content: "one", display: true }, systemPrompt: "replacement" };
		});
		pi.on("before_agent_start", (event, ctx) => {
			seen.push(event.systemPrompt, ctx.getSystemPrompt());
			return { message: { customType: "two", content: "two", display: false }, systemPrompt: "" };
		});
	});
	const result = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "hello" }, { cwd });
	expect(result.messages.map(({ customType }) => customType)).toEqual(["one", "two"]);
	expect(result.systemPromptOptions.forceSystemPrompt).toBe("");
	expect(seen[0]).toContain("first update");
	expect(seen.slice(1)).toEqual(["replacement", "replacement"]);
});

it("transforms cloned context in two phases and reports removing a leading system message", async () => {
	const trace: string[][] = [];
	const { runner, errors } = await host((pi) => {
		pi.on("context", (event) => {
			trace.push(event.messages.map(({ role }) => role));
			event.messages.shift();
		});
		pi.on("context", (event) => {
			trace.push(event.messages.map(({ role }) => role));
			return { messages: [...event.messages, user("new")] };
		});
		pi.on("context_with_system", (event) => {
			trace.push(event.messages.map(({ role }) => role));
			const first = event.messages[0];
			expect(first).toMatchObject({ role: "system" });
			event.messages.shift();
		});
		pi.on("context_with_system", (event) => {
			trace.push(event.messages.map(({ role }) => role));
		});
	});
	const original: AgentMessage[] = [{ role: "system", content: "system", timestamp: 0 }, user("old"), user("kept")];
	expect(await runner.emitContext(original)).toEqual([user("kept"), user("new")]);
	expect(original).toHaveLength(3);
	expect(trace).toEqual([["user", "user"], ["user"], ["system", "user", "user"], ["user", "user"]]);
	expect(errors).toMatchObject([{ event: "context_with_system", error: "Handler removed the leading system message" }]);
});

it("chains provider requests through null, shares mutable headers, and passes the original warming proposal", async () => {
	const { runner } = await host((pi) => {
		pi.on("before_provider_request", () => null);
		pi.on("before_provider_request", ({ payload }) => ({ prior: payload }));
		pi.on("before_provider_headers", ({ headers }) => {
			headers.remove = null;
		});
		pi.on("before_provider_headers", ({ headers }) => {
			headers.observe = String(headers.remove);
		});
		pi.on("cache_warming_decision", () => ({ action: "stop" }));
		pi.on("cache_warming_decision", ({ action }) => ({ action }));
	});
	expect(await runner.emitBeforeProviderRequest({ initial: true })).toEqual({ prior: null });
	expect(await runner.emitBeforeProviderHeaders({ remove: "one" })).toEqual({ remove: null, observe: "null" });
	expect(
		await runner.emitCacheWarmingDecision({
			type: "cache_warming_decision",
			action: "warm",
			warmCost: 1,
			missCost: 2,
			continuationProbability: 0.3,
		}),
	).toBe("warm");
});

it("chains message replacements and attributes invalid role changes while applying later replacements", async () => {
	const { runner, errors } = await host((pi) => {
		pi.on("message_end", () => ({ message: user("intermediate") }));
		pi.on("message_end", () => ({ message: { role: "system", content: "invalid", timestamp: 0 } }));
		pi.on("message_end", ({ message }) => ({
			message: user(message.role === "user" ? `${message.content}!` : "wrong"),
		}));
	});
	expect(await runner.emitMessageEnd({ type: "message_end", message: user("first") })).toEqual(user("intermediate!"));
	expect(errors).toMatchObject([
		{ event: "message_end", error: "message_end handlers must return a message with the same role" },
	]);
});

const preview = { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true };

type BoundaryEvent = Parameters<ExtensionRunner["emitBoundary"]>[0];

const boundaryEvents: BoundaryEvent[] = [
	{ type: "agent_before_settle", outcome: "completed" },
	{
		type: "turn_end",
		outcome: "completed",
		turnIndex: 0,
		message: user("message"),
		toolResults: [],
		messageEntryId: "message",
		toolResultEntryIds: [],
	},
];

it.each(boundaryEvents)("rebuilds boundary previews and lets later $type handlers recover", async (event) => {
	const { runner, errors } = await host((pi) => {
		const first = () => ({ entries: [{ type: "custom" as const, customType: "invalid" }], continue: true });
		const second = ({ continue: carry }: { continue: boolean }) => {
			expect(carry).toBe(true);
			return { entries: [{ type: "custom" as const, customType: "valid" }], continue: false };
		};
		if (event.type === "agent_before_settle") {
			pi.on(event.type, first);
			pi.on(event.type, second);
		} else {
			pi.on(event.type, first);
			pi.on(event.type, second);
		}
	});
	const result = await runner.emitBoundary(event, (drafts) => {
		if (drafts[0]?.type === "custom" && drafts[0].customType === "invalid") throw new Error("invalid draft");
		return { ...preview, canContinue: drafts.length === 0 };
	});
	expect(result).toEqual({
		entries: [{ type: "custom", customType: "valid" }],
		continue: false,
		context: { ...preview, canContinue: false },
		valid: true,
	});
	expect(errors).toMatchObject([{ event: event.type, error: "Invalid boundary entries: invalid draft" }]);
});

it("discards invalid final boundary drafts and their continuation request", async () => {
	const { runner, errors } = await host((pi) => {
		pi.on("agent_before_settle", () => ({ entries: [{ type: "custom", customType: "invalid" }], continue: true }));
	});
	const result = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, (entries) => {
		if (entries.length) throw new Error("invalid");
		return preview;
	});
	expect(result).toEqual({ entries: [], continue: false, context: preview, valid: false });
	expect(errors).toHaveLength(1);
});

it("passes mutated tool input to later handlers and stops at the first explicit denial", async () => {
	const later = vi.fn();
	const { runner } = await host((pi) => {
		pi.on("tool_call", (event) => {
			if (isToolCallEventType<"custom", { value: number }>("custom", event)) event.input.value = 3;
		});
		pi.on("tool_call", (event) => ({
			block: isToolCallEventType<"custom", { value: number }>("custom", event) && event.input.value === 3,
			reason: "policy",
			terminate: true,
		}));
		pi.on("tool_call", later);
	});
	expect(await runner.emitToolCall({ type: "tool_call", toolCallId: "id", toolName: "custom", input: {} })).toEqual({
		block: true,
		reason: "policy",
		terminate: true,
	});
	expect(later).not.toHaveBeenCalled();
});

it("fails closed with extension attribution when a tool call handler throws", async () => {
	const later = vi.fn();
	const { runner, errors } = await host((pi) => {
		pi.on("tool_call", () => {
			throw new Error("reject call");
		});
		pi.on("tool_call", later);
	});
	await expect(
		runner.emitToolCall({ type: "tool_call", toolCallId: "id", toolName: "custom", input: {} }),
	).rejects.toThrow('Extension "<inline:1>" failed during tool_call: reject call');
	expect(errors).toMatchObject([{ extensionPath: "<inline:1>", event: "tool_call", error: "reject call" }]);
	expect(later).not.toHaveBeenCalled();
});

it("keeps JSON null, distinguishes explicit clears, and drops structured output after content replacement", async () => {
	const seen: unknown[] = [];
	const { runner } = await host((pi) => {
		pi.on("tool_result", () => ({ structuredContent: null, details: undefined }));
		pi.on("tool_result", (event) => {
			seen.push(event.structuredContent, event.details);
			if (event.toolName === "changed") return { content: [{ type: "text", text: "changed" }], isError: false };
		});
		pi.on("tool_result", (event) => {
			seen.push(Object.hasOwn(event, "structuredContent"));
		});
	});
	const resultEvent = {
		type: "tool_result" as const,
		toolCallId: "id",
		input: {},
		content: [],
		details: { before: true },
		isError: true,
		structuredContent: { before: true },
	};
	expect(await runner.emitToolResult({ ...resultEvent, toolName: "original" })).toStrictEqual({
		structuredContent: null,
		details: undefined,
	});
	expect(await runner.emitToolResult({ ...resultEvent, toolName: "changed" })).toStrictEqual({
		structuredContent: undefined,
		details: undefined,
		content: [{ type: "text", text: "changed" }],
		isError: false,
	});
	expect(seen).toEqual([null, undefined, true, null, undefined, false]);
});

it("uses the first valid shell override and fails closed for invalid shell decisions", async () => {
	const later = vi.fn();
	const response = { output: "external", exitCode: 0, cancelled: false, truncated: false };
	const { runner, errors } = await host((pi) => {
		pi.on("user_bash", () => undefined);
		pi.on("user_bash", () => ({ result: response }));
		pi.on("user_bash", later);
	});
	expect(await runner.emitUserBash({ type: "user_bash", command: "valid", cwd, excludeFromContext: false })).toEqual({
		result: response,
	});
	expect(later).not.toHaveBeenCalled();
	expect(errors).toHaveLength(0);
	const invalid = await host((pi) => {
		pi.on("user_bash", () => ({}) as { result: typeof response });
		pi.on("user_bash", later);
	});
	await expect(
		invalid.runner.emitUserBash({ type: "user_bash", command: "", cwd, excludeFromContext: false }),
	).rejects.toThrow("Invalid user_bash handler result");
	expect(invalid.errors).toMatchObject([
		{ event: "user_bash", error: expect.stringContaining("Invalid user_bash handler result") },
	]);
	expect(later).not.toHaveBeenCalled();
});

it.each(boundaryEvents)("A throwing boundary handler cannot bypass draft validation ($type)", async (event) => {
	const mutate = ({ entries }: { entries: SessionBoundaryDraft[] }) => {
		entries.push({ type: "custom", customType: "invalid" });
		throw new Error("mutated and threw");
	};
	const { runner, errors } = await host((pi) => {
		if (event.type === "turn_end") pi.on("turn_end", mutate);
		else pi.on("agent_before_settle", mutate);
	});
	const result = await runner.emitBoundary(event, (entries) => {
		if (entries.length) throw new Error("invalid draft");
		return preview;
	});
	expect(result).toMatchObject({ valid: false, entries: [], continue: false });
	expect(errors.map(({ error }) => error)).toEqual(["mutated and threw", "Invalid boundary entries: invalid draft"]);
});
