import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	buildContextEntries,
	buildSessionContext,
	buildSessionProjection,
	calculateContextTokens,
	estimateContextTokens,
	estimateTokens,
	PendingToolCallsError,
	type ProjectionReplacement,
	ProjectionReplacementError,
	type SessionEntry,
	SessionManager,
	SessionProjectionError,
} from "../../src/session/index.ts";
import { decodeSession } from "../../src/session/migrate.ts";
import { assistant, call, epoch, message, result, timestamp, usage, user } from "./fixtures.ts";

const system: SystemMessage = {
	role: "system",
	content: "Original opaque instructions",
	sections: { one: "old", two: "remove" },
	toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
	timestamp: epoch,
};

function compaction(id: string, parentId: string, firstKeptEntryId: string): SessionEntry {
	return { type: "compaction", id, parentId, timestamp, firstKeptEntryId, tokensBefore: 100, summary: "summary" };
}

function replace(firstEntryId: string, lastEntryId: string, text = "fold summary"): ProjectionReplacement {
	return {
		firstEntryId,
		lastEntryId,
		message: { role: "custom", customType: "fold", content: text, display: false, timestamp: epoch },
	};
}

describe("compaction and structural projection", () => {
	it("emits a checkpoint and summary first, retains a valid tail, and replays branch settings", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage(system);
		await manager.appendMessage(user("dropped"));
		await manager.appendMessage(assistant());
		await manager.appendThinkingLevelChange("high");
		const kept = await manager.appendMessage(user("kept"));
		const checkpoint = await manager.appendCompaction("summary", kept, 612, { readFiles: [] }, false, usage);
		const latest = await manager.appendModelChange("anthropic", "virtual");
		const expected = [system, { role: "compactionSummary", summary: "summary", tokensBefore: 612 }, user("kept")];
		expect(manager.buildContextEntries().map((entry) => entry.id)).toEqual([checkpoint, kept, latest]);
		expect(manager.buildSessionContext()).toMatchObject({
			messages: expected.map((value) => ({
				...value,
				...(value.role === "system" ? { timestamp: expect.any(Number) } : {}),
			})),
			thinkingLevel: "high",
			model: { provider: "anthropic", modelId: "virtual" },
		});
		expect(manager.getEntry(checkpoint)).toMatchObject({
			firstKeptEntryId: kept,
			usage,
			systemMessage: { content: system.content },
		});
		expect(manager.buildSessionProjection()).toEqual(buildSessionProjection(manager.getEntries(), manager.getLeafId()));

		const retainNone = await manager.appendCompaction("retain none", null, 250);
		expect(manager.getEntry(retainNone)).toMatchObject({ firstKeptEntryId: retainNone });
		expect(manager.buildContextEntries().map((entry) => entry.id)).toEqual([retainNone]);
		expect(manager.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
		]);
	});

	it("rejects missing, sibling, and forward anchors before publishing a compaction", async () => {
		const manager = SessionManager.inMemory();
		const root = await manager.appendMessage(user("root"));
		const sibling = await manager.appendMessage(user("sibling"));
		manager.branch(root);
		const leaf = await manager.appendMessage(user("leaf"));
		await expect(manager.appendCompaction("invalid", sibling, 100)).rejects.toBeInstanceOf(SessionProjectionError);
		await expect(manager.appendCompaction("invalid", "missing", 100)).rejects.toThrow(/invalid firstKeptEntryId/);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getEntryCount()).toBe(3);

		const forward = [message("a", null, user("first")), compaction("c", "a", "b"), message("b", "c", user("future"))];
		expect(() => buildContextEntries(forward)).toThrow(/invalid firstKeptEntryId b/);
	});

	it("reconstructs legacy system state and skips older retained summary entries", () => {
		const entries = [
			message("s1", null, system),
			message("u1", "s1", user("prompt")),
			compaction("old", "u1", "u1"),
			message("s2", "old", {
				role: "system",
				content: "Additional instructions",
				sections: { one: "new", two: null },
				toolsRemoved: [{ name: "read" }],
				timestamp: epoch + 2,
			}),
			compaction("new", "s2", "u1"),
		];
		const projected = buildSessionProjection(entries);
		expect(projected.messages).toEqual([
			{
				role: "system",
				content: "Original opaque instructions\n\nAdditional instructions",
				sections: { one: "new" },
				timestamp: epoch,
			},
			{ role: "compactionSummary", summary: "summary", tokensBefore: 100, timestamp: epoch },
			user("prompt"),
		]);
		expect(projected.entries.find((entry) => entry.sourceEntry.id === "old")?.messages).toEqual([]);
		expect(buildContextEntries(entries).map((entry) => entry.id)).toEqual(["new", "u1", "old"]);
	});

	it("applies the latest context edit on the current branch and preserves original entries and metadata", async () => {
		const manager = SessionManager.inMemory();
		const uid = await manager.appendMessage(user("original"));
		const aid = await manager.appendMessage(assistant());
		const cid = await manager.appendCustomMessageEntry("example", "original custom", false, { n: 1 });
		await manager.appendContextEdit(uid, null);
		await manager.appendContextEdit(aid, { content: "edited answer" });
		await manager.appendContextEdit(cid, { content: "edited custom" });
		await manager.appendContextEdit(uid, { content: "edited user" });
		const projection = manager.buildSessionProjection();
		expect(projection.messages).toMatchObject([
			{ role: "user", content: "edited user" },
			{ role: "assistant", content: [{ type: "text", text: "edited answer" }], usage },
			{ role: "custom", content: "edited custom", customType: "example", display: false, details: { n: 1 } },
		]);
		expect(projection.entries[0]?.sourceEntry).toBe(manager.getEntry(uid));
		expect(manager.getEntry(uid)).toMatchObject({ message: { content: "original" } });
		manager.branch(cid);
		expect(manager.buildSessionContext().messages[0]).toEqual(user("original"));
	});

	it("refuses to checkpoint a pending tool exchange and accepts the subsequent result", async () => {
		const manager = SessionManager.inMemory();
		const assistantId = await manager.appendMessage(call("pending"));
		await expect(manager.appendCompaction("premature", assistantId, 100)).rejects.toThrow(/pending tool exchange/);
		expect(manager.getLeafId()).toBe(assistantId);
		await manager.appendMessage(result("pending"));
		await manager.appendCompaction("after tools", assistantId, 100);
		expect(manager.buildSessionProjection()).toEqual(buildSessionProjection(manager.getEntries()));
	});

	it("matches duplicate call IDs in issue order, checks tool names, and preserves recorded call identities", async () => {
		const manager = SessionManager.inMemory();
		const request = assistant([
			{ type: "toolCall", id: "reused", name: "read", arguments: {} },
			{ type: "toolCall", id: "reused", name: "grep", arguments: {} },
		]);
		const assistantId = await manager.appendMessage(request);
		expect(manager.pendingToolCalls().map(({ toolCall }) => toolCall.name)).toEqual(["read", "grep"]);
		await expect(manager.appendMessage({ ...result("reused"), toolName: "grep" })).rejects.toThrow("does not match");
		await manager.appendMessage(result("reused"));
		expect(manager.pendingToolCalls()).toMatchObject([{ assistantEntryId: assistantId, toolCall: { name: "grep" } }]);
		await expect(manager.appendMessage(result("reused"))).rejects.toThrow("does not match");
		await manager.appendMessage({ ...result("reused"), toolName: "grep" });
		expect(manager.pendingToolCalls()).toEqual([]);
		await expect(manager.appendContextEdit(assistantId, { content: [...request.content].reverse() })).rejects.toThrow(
			"identity",
		);
		await expect(
			manager.appendContextEdit(assistantId, { content: call("renamed", "reused").content }),
		).rejects.toThrow("inserts tool call");
		await manager.appendContextEdit(assistantId, {
			content: [...request.content, { type: "text", text: "shortened" }],
		});
		const nextAssistantId = await manager.appendMessage(call("reused"));
		expect(manager.pendingToolCalls()).toMatchObject([{ assistantEntryId: nextAssistantId }]);
		await manager.appendMessage(result("reused"));
	});

	it("requires explicit interruption results before advancing or summarizing a pending exchange", async () => {
		const manager = SessionManager.inMemory();
		const root = await manager.appendMessage(user("root"));
		const assistantId = await manager.appendMessage(call("open"));
		const bash = {
			role: "bashExecution" as const,
			command: "test",
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: epoch,
		};
		for (const append of [
			() => manager.appendMessage(user("next")),
			() => manager.appendMessage(bash),
			() => manager.appendMessage({ ...bash, excludeFromContext: true }),
			() =>
				manager.appendMessage({
					role: "custom",
					customType: "plugin",
					display: false,
					content: "next",
					timestamp: epoch,
				}),
			() => manager.appendCustomMessageEntry("plugin", "next", false),
			() => manager.appendCompaction("summary", null, 100),
			() => manager.branchWithSummary(root, "summary"),
		]) {
			await expect(append()).rejects.toBeInstanceOf(PendingToolCallsError);
		}
		await manager.appendMessage(assistant());
		expect(manager.pendingToolCalls()).toMatchObject([{ assistantEntryId: assistantId, toolCall: { id: "open" } }]);
		await manager.appendMessage({ ...result("open"), isError: true, content: [{ type: "text", text: "Interrupted" }] });
		await manager.appendMessage(user("next"));
		expect(manager.pendingToolCalls()).toEqual([]);
		expect(manager.buildSessionProjection().messages.at(-1)).toEqual(user("next"));
	});

	it("rejects a later checkpoint that moves the retained anchor backward", async () => {
		const manager = SessionManager.inMemory();
		const first = await manager.appendMessage(user("discarded"));
		const retained = await manager.appendMessage(user("kept"));
		const checkpoint = await manager.appendCompaction("first", retained, 100);
		await expect(manager.appendCompaction("backward", first, 100)).rejects.toThrow("retained floor");
		expect(() => buildSessionProjection([...manager.getEntries(), compaction("backward", checkpoint, first)])).toThrow(
			"retained floor",
		);
		const empty = await manager.appendCompaction("none", null, 100);
		await expect(manager.appendCompaction("backward again", empty, 100)).rejects.toThrow("retained floor");
		const next = await manager.appendMessage(user("next"));
		await expect(manager.appendCompaction("valid", next, 100)).resolves.toBeDefined();
	});

	it("allows an older checkpoint to discard an unanswered call and rejects a result across that boundary", () => {
		const prefix = [
			message("call", null, call("lost")),
			compaction("cut", "call", "cut"),
			message("next", "cut", user("continue")),
		];
		expect(buildSessionProjection(prefix).messages.map(({ role }) => role)).toEqual(["compactionSummary", "user"]);
		expect(() => buildSessionProjection([...prefix, message("late", "next", result("lost"))])).toThrow(
			"no matching call",
		);
	});

	it("guards compaction and edits against splitting a tool exchange, even with parallel results", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage(user("run it"));
		const assistantId = await manager.appendMessage(call("a", "b"));
		await manager.appendMessage({ role: "system", content: "transparent system delta", timestamp: epoch });
		const resultA = await manager.appendMessage(result("a"));
		const resultB = await manager.appendMessage(result("b"));
		await expect(manager.appendContextEdit(assistantId, null)).rejects.toThrow(/cuts tool exchange/);
		await expect(manager.appendContextEdit(assistantId, { content: "no calls" })).rejects.toThrow(/cuts tool exchange/);
		await expect(manager.appendContextEdit(resultA, null)).rejects.toThrow(/cuts tool exchange/);
		await expect(manager.appendCompaction("bad cut", resultB, 100)).rejects.toThrow(/cuts tool exchange/);
		await expect(manager.appendMessage(result("foreign"))).rejects.toThrow(/no matching call/);
		expect(manager.getLeafId()).toBe(resultB);

		await manager.appendContextEdit(resultA, { content: "short result" });
		await manager.appendCompaction("good cut", assistantId, 110);
		expect(manager.buildSessionContext().messages.filter((item) => item.role === "toolResult")).toMatchObject([
			{ toolCallId: "a", content: [{ type: "text", text: "short result" }] },
			{ toolCallId: "b" },
		]);
	});
});

describe("replacement projection", () => {
	it("keeps interrupted calls available until their results can be replaced with them", async () => {
		const manager = SessionManager.inMemory();
		const a = await manager.appendMessage(call("a"));
		await manager.appendMessage(assistant());
		await manager.appendMessage(call("b"));
		await manager.appendMessage(assistant());
		expect(() => manager.buildSessionProjection([replace(a, a)])).toThrow(ProjectionReplacementError);
		const lateA = await manager.appendMessage(result("a"));
		const lateB = await manager.appendMessage(result("b"));
		expect(() => manager.buildSessionProjection([replace(a, lateA)])).toThrow(ProjectionReplacementError);
		expect(manager.buildSessionProjection([replace(a, lateB)]).messages).toEqual([replace(a, lateB).message]);
	});

	const entries: SessionEntry[] = [
		message("before", null, user("untouched")),
		message("call", "before", call("read")),
		message("result", "call", result("read")),
		message("user1", "result", user("keep first")),
		{
			type: "custom_message",
			id: "reminder",
			parentId: "user1",
			timestamp,
			customType: "reminder",
			display: false,
			content: "drop",
		},
		message("user2", "reminder", user("keep second")),
		message("answer", "user2", assistant()),
		message("tail", "answer", user("tail")),
	];

	it("preserves user messages in order and emits each summary once in branch order", () => {
		const last = replace("answer", "answer", "second");
		const first = replace("call", "user2", "first");
		const projected = buildSessionProjection(entries, undefined, undefined, [last, first]);
		expect(projected.messages).toEqual([
			user("untouched"),
			user("keep first"),
			user("keep second"),
			first.message,
			last.message,
			user("tail"),
		]);
		expect(projected.entries.find((entry) => entry.sourceEntry.id === "user2")?.messages).toEqual([
			user("keep second"),
			first.message,
		]);
		expect(buildSessionContext(entries, undefined, undefined, [last, first]).messages).toEqual(projected.messages);
		expect(JSON.stringify(projected.messages[0])).toBe(JSON.stringify(buildSessionContext(entries).messages[0]));
	});

	it("keeps system and tool state updates in place inside a replaced range", () => {
		const update: SystemMessage = {
			role: "system",
			content: "New instructions",
			toolsRemoved: [{ name: "read" }],
			timestamp: epoch,
		};
		const addition: SystemMessage = {
			role: "system",
			content: "",
			toolsAdded: [{ name: "write", description: "Write a file", parameters: {} }],
			timestamp: epoch,
		};
		const history = [
			message("system", null, system),
			message("start", "system", assistant()),
			message("update", "start", update),
			message("kept", "update", user("keep")),
			message("addition", "kept", addition),
			message("end", "addition", assistant()),
		];
		const replacement = replace("start", "end");
		const projected = buildSessionProjection(history, undefined, undefined, [replacement]);
		expect(projected.messages).toEqual([system, update, user("keep"), addition, replacement.message]);
		expect(projected.entries.find(({ sourceEntry }) => sourceEntry.id === "update")?.messages).toEqual([update]);
	});

	it.each([
		["missing first", [replace("missing", "result")], "active branch"],
		["missing last", [replace("call", "missing")], "active branch"],
		["reversed", [replace("result", "call")], "reversed"],
		["overlap", [replace("call", "user1"), replace("user1", "user2")], "overlapping"],
		["call only", [replace("call", "call")], "cuts tool exchange"],
		["result only", [replace("result", "result")], "cuts tool exchange"],
		["pair split across replacements", [replace("call", "call"), replace("result", "result")], "cuts tool exchange"],
	])("rejects a %s replacement with a typed error", (name, replacements, reason) => {
		expect(() => buildSessionProjection(entries, undefined, undefined, replacements)).toThrow(
			ProjectionReplacementError,
		);
		expect(() => buildSessionProjection(entries, undefined, undefined, replacements)).toThrow(reason);
	});

	it("rejects off-branch IDs and every pre-checkpoint endpoint even when pi retains the entry", () => {
		const combined = [
			...entries,
			message("sibling", "before", user("sibling")),
			compaction("checkpoint", "tail", "user1"),
			message("after", "checkpoint", user("after")),
		];
		expect(() => buildSessionProjection(combined, "after", undefined, [replace("sibling", "after")])).toThrow(
			ProjectionReplacementError,
		);
		expect(() => buildSessionProjection(combined, "after", undefined, [replace("user1", "after")])).toThrow(
			/latest compaction/,
		);
		expect(() => buildSessionProjection(combined, "after", undefined, [replace("checkpoint", "after")])).toThrow(
			/latest compaction/,
		);
		expect(buildSessionContext(combined, "after", undefined, [replace("after", "after")]).messages.at(-1)).toEqual(
			replace("after", "after").message,
		);
	});
});

describe("incremental projection", () => {
	it("matches a full rebuild over seeded random appends, edits, branch moves, and compactions", async () => {
		let seed = 7103;
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed % limit;
		};
		const manager = SessionManager.inMemory();
		for (let step = 0; step < 250; step++) {
			const branch = manager.getBranch();
			const leaf = manager.getLeafId();
			const snapshot = manager.buildSessionProjection();
			const previous = JSON.stringify(snapshot);
			switch (random(11)) {
				case 0:
					await manager.appendModelChange("test", `model-${step}`);
					break;
				case 1:
					await manager.appendThinkingLevelChange(step % 2 === 0 ? "high" : "medium");
					break;
				case 2:
					if (leaf) await manager.appendLabelChange(leaf, `label ${step}`);
					break;
				case 3:
					await manager.appendCustomMessageEntry("test", `custom ${step}`, false, { step });
					break;
				case 4: {
					const root = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
					if (root) await manager.appendContextEdit(root.id, { content: `edited ${step}` });
					break;
				}
				case 5:
					await manager.appendCompaction(`summary ${step}`, null, step);
					break;
				case 6: {
					const target = branch[random(branch.length)];
					if (target) manager.branch(target.id);
					break;
				}
				case 7:
					await manager.appendMessage(assistant());
					break;
				case 8:
					await manager.appendCustomEntry("state", { step });
					break;
				default:
					await manager.appendMessage(user(`prompt ${step}`));
			}
			const actual = manager.buildSessionProjection();
			const rebuilt = buildSessionProjection(manager.getEntries(), manager.getLeafId());
			expect(actual).toEqual(rebuilt);
			expect(JSON.stringify(actual)).toBe(JSON.stringify(rebuilt));
			expect(JSON.stringify(snapshot)).toBe(previous);
			expect(manager.buildContextEntries()).toEqual(rebuilt.entries.map((entry) => entry.sourceEntry));
			expect(manager.buildSessionProjection()).not.toBe(actual);
		}
	});

	it("increments replacements through tail appends and invalidates the overlay when custom state changes", async () => {
		const manager = SessionManager.inMemory();
		const first = await manager.appendMessage(user("before"));
		const folded = await manager.appendMessage(assistant());
		const replacements = [replace(folded, folded)];
		const before = manager.getProjectionView(replacements);
		const beforeSnapshot = manager.buildSessionProjection(replacements);
		expect(manager.getProjectionView([replace(folded, folded)])).toBe(before);

		await manager.appendLabelChange(first, "label only");
		const labeled = manager.getProjectionView(replacements);
		expect(labeled.messages).toBe(before.messages);
		expect(labeled.entries[0]).toBe(before.entries[0]);
		await manager.appendMessage(call("new"));
		await manager.appendMessage(result("new"));
		const after = manager.getProjectionView(replacements);
		expect(after.entries[0]).toBe(before.entries[0]);
		expect(after).toEqual(buildSessionProjection(manager.getEntries(), undefined, undefined, replacements));
		expect(beforeSnapshot.messages).toEqual([user("before"), replacements[0]?.message]);

		await manager.appendCustomEntry("changed-overlay");
		expect(manager.getProjectionView(replacements).entries[0]).not.toBe(before.entries[0]);
		expect(manager.buildSessionProjection()).toEqual(buildSessionProjection(manager.getEntries()));
	});

	it("reuses the growing request arrays and returns independent mutable, cloneable public arrays", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage(user("first"));
		const first = manager.buildSessionProjection();
		const requestView = manager.getProjectionView();
		await manager.appendMessage(call("a"));
		await manager.appendMessage(result("a"));
		const current = manager.buildSessionProjection();
		expect(first.messages).toHaveLength(1);
		expect(current.entries[0]).toEqual(first.entries[0]);
		expect(manager.getProjectionView()).toBe(requestView);
		expect(requestView.messages).toHaveLength(3);
		expect(structuredClone(current)).toEqual(current);
		const context = manager.buildSessionContext();
		const contextEntries = manager.buildContextEntries();
		expect(structuredClone(context)).toEqual(context);
		expect(structuredClone(contextEntries)).toEqual(contextEntries);
		context.messages.pop();
		contextEntries.reverse();
		current.entries[0]?.messages.pop();
		expect(manager.buildContextEntries().at(-1)?.type).toBe("message");
		expect(manager.buildSessionProjection().entries[0]?.messages).toEqual([user("first")]);
		expect(current.messages.slice(1)).toEqual([call("a"), result("a")]);
		expect(current.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(Object.keys(current.messages)).toEqual(["0", "1", "2"]);
		expect(Object.getOwnPropertyDescriptor(current.messages, "length")?.value).toBe(3);
		expect(Reflect.set(current.messages, "0", user("changed"))).toBe(true);
		expect(requestView.messages[0]).toEqual(user("first"));
	});
});

describe("token estimates", () => {
	it("uses UTF-16 lengths, fixed image estimates, tool JSON and pi's usage fallback", () => {
		const image: AgentMessage = { ...user(""), content: [{ type: "image", data: "AA==", mimeType: "image/png" }] };
		expect(estimateTokens(image)).toBe(1200);
		expect(estimateTokens(user("😀😀x"))).toBe(2);
		expect(estimateTokens(call("x"))).toBe(Math.ceil(("read".length + '{"path":"a.txt"}'.length) / 4));
		expect(estimateTokens({ ...system, sections: { gone: null, current: "new" } })).toBe(
			Math.ceil(
				("Original opaque instructions".length +
					"new".length +
					'Removed system prompt section "gone".'.length +
					JSON.stringify(system.toolsAdded).length) /
					4,
			),
		);
		expect(calculateContextTokens({ ...usage, totalTokens: 0 })).toBe(58);
		expect(calculateContextTokens({ ...usage, totalTokens: 42 })).toBe(42);
	});

	it("uses the latest successful nonzero usage and estimates only subsequent messages", () => {
		const errored = { ...assistant(), stopReason: "error" as const };
		const zero = {
			...assistant(),
			usage: { ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		};
		const messages = [user("ahead"), assistant(), errored, zero, user("12345678")];
		expect(estimateContextTokens(messages)).toEqual({
			tokens: 64,
			usageTokens: 58,
			trailingTokens: 6,
			lastUsageIndex: 1,
		});
		expect(estimateContextTokens([user("abc"), zero])).toEqual({
			tokens: 3,
			usageTokens: 0,
			trailingTokens: 3,
			lastUsageIndex: null,
		});
	});
});

it("loads a pi system patch with omitted content and keeps its position in a legacy branch", () => {
	const tree = decodeSession(
		[
			{ type: "session", version: 3, id: "legacy", cwd: process.cwd(), timestamp },
			message("u", null, user("prior prompt")),
			{
				type: "message",
				id: "s",
				parentId: "u",
				timestamp,
				message: { role: "system", timestamp: epoch, sections: { fixture: "new" } },
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	).tree;
	const context = buildSessionProjection(tree.getEntries()).messages;
	expect(context).toEqual([
		user("prior prompt"),
		{ role: "system", content: "", timestamp: epoch, sections: { fixture: "new" } },
	]);
});
