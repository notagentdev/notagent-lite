import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateRequestTokens,
	findCutPoint,
	findTurnStartIndex,
	prepareCompaction,
	shouldCompact,
	shouldCompactRequest,
	validateCompactionAnchor,
} from "../../src/compaction/index.ts";
import { buildSessionProjection } from "../../src/session/index.ts";
import type { CompactionEntry, SessionEntry } from "../../src/session/types.ts";
import { assistant, branch, message, timestamp, tool, user } from "./fixtures.ts";

const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 10 };

describe("compaction planning", () => {
	it("uses provider usage and the estimated tail for the context being compacted", () => {
		const reply = fauxAssistantMessage("short reply");
		const entries = branch(
			user("first", "early context".repeat(20)),
			message("reply", { ...reply, usage: { ...reply.usage, totalTokens: 1800 } }),
			user("next", "R".repeat(80)),
		);
		expect(prepareCompaction(entries, settings)?.tokensBefore).toBe(1820);
	});

	it("uses a strict reserve threshold and respects the enabled switch", () => {
		expect(DEFAULT_COMPACTION_SETTINGS).toEqual({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
		expect(shouldCompact(80, 100, { ...settings, reserveTokens: 20 })).toBe(false);
		expect(shouldCompact(81, 100, { ...settings, reserveTokens: 20 })).toBe(true);
		expect(shouldCompact(100, 100, { ...settings, reserveTokens: 0 })).toBe(false);
		expect(shouldCompact(101, 100, { ...settings, enabled: false, reserveTokens: 20 })).toBe(false);
	});

	it("requires positive fill when the reserve exceeds the context window", () => {
		expect(shouldCompact(0, 100, { ...settings, reserveTokens: 200 })).toBe(false);
		expect(shouldCompact(1, 100, { ...settings, reserveTokens: 200 })).toBe(true);
	});

	it("checks admitted input together with the final system prompt and tool declarations", () => {
		const base = {
			systemPrompt: "A".repeat(80),
			tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
			messages: [user("old", "prior").message],
		};
		const current = { ...base, messages: [...base.messages, user("new", "A".repeat(40)).message] };
		const threshold = { ...settings, reserveTokens: 9 };
		const window = estimateRequestTokens(base) + threshold.reserveTokens;
		expect(shouldCompactRequest(base, window, threshold)).toBe(false);
		expect(shouldCompactRequest(current, window, threshold)).toBe(true);
		expect(shouldCompactRequest({ ...current, tools: [] }, window, threshold)).toBe(false);
		expect(shouldCompactRequest({ ...current, systemPrompt: "" }, window, threshold)).toBe(false);
	});

	it("keeps a useful recent turn and includes its adjacent metadata in the retained range", () => {
		const metadata: SessionEntry = { type: "custom", customType: "bookmark", id: "meta", parentId: null, timestamp };
		const entries = branch(user("u1", "earlier request"), assistant("a1", "old"), metadata, user("u2", "R".repeat(60)));
		expect(findCutPoint(entries, 0, entries.length, 10)).toEqual({
			firstKeptEntryIndex: 2,
			turnStartIndex: -1,
			isSplitTurn: false,
		});
		expect(prepareCompaction(entries, settings)).toMatchObject({
			firstKeptEntryId: "meta",
			isSplitTurn: false,
			messagesToSummarize: [{ role: "user", content: "earlier request" }, { role: "assistant" }],
		});
		expect(prepareCompaction(entries, { ...settings, keepRecentTokens: 1000 })).toBeUndefined();
	});

	it("splits a long turn without cutting a parallel tool exchange", () => {
		const calls = [fauxToolCall("read", { path: "x" }, { id: "x" }), fauxToolCall("read", { path: "y" }, { id: "y" })];
		const entries = branch(
			user("u1", "request"),
			assistant("a1", "earlier work"),
			assistant("a2", calls),
			tool("r1", "x", "X".repeat(200)),
			tool("r2", "y", "Y".repeat(200)),
		);
		expect(findTurnStartIndex(entries, 4, 0)).toBe(0);
		expect(findTurnStartIndex(entries, 4, 1)).toBe(-1);
		expect(findCutPoint(entries, 0, entries.length, 10)).toEqual({
			firstKeptEntryIndex: 2,
			turnStartIndex: 0,
			isSplitTurn: true,
		});
		expect(prepareCompaction(entries, settings)).toMatchObject({
			firstKeptEntryId: "a2",
			isSplitTurn: true,
			messagesToSummarize: [],
			turnPrefixMessages: [{ role: "user" }, { role: "assistant" }],
		});
		expect(() => validateCompactionAnchor(entries, "r1")).toThrow(/Invalid compaction anchor/);
		expect(() => validateCompactionAnchor(entries, "sibling")).toThrow(/Invalid compaction anchor/);
		expect(() => validateCompactionAnchor(entries, "a2")).not.toThrow();
		expect(() => validateCompactionAnchor(entries, null)).not.toThrow();
	});

	it("preserves unsent input unless a closed suffix contains an omitted attempt", () => {
		const failed = message("failed", fauxAssistantMessage("", { stopReason: "aborted" }));
		const omit: SessionEntry = {
			type: "context_edit",
			id: "omit",
			parentId: null,
			timestamp,
			replacement: null,
			targetId: "failed",
		};
		const first = user("u", "request".repeat(20));
		expect(prepareCompaction(branch(first, failed, omit), settings)).toMatchObject({ firstKeptEntryId: "failed" });
		const replacement: SessionEntry = {
			...omit,
			id: "replace",
			targetId: "u",
			replacement: { content: "new input".repeat(20) },
		};
		expect(prepareCompaction(branch(first, failed, omit, replacement), settings)).toBeUndefined();
	});

	it("rejects an invalid persisted checkpoint even when it is the latest entry", () => {
		const checkpoint: CompactionEntry = {
			type: "compaction",
			id: "c",
			parentId: null,
			timestamp,
			summary: "summary",
			tokensBefore: 10,
			firstKeptEntryId: "missing",
		};
		expect(() => prepareCompaction(branch(user("u", "hello"), checkpoint), settings)).toThrow(/firstKeptEntryId/);
	});

	it("uses the latest checkpoint ID when summaries match and restores legacy prompt and tool state", () => {
		const declaration = { name: "read", description: "Read", parameters: { type: "object" } };
		const system = message("s", {
			role: "system",
			content: "original instructions",
			toolsAdded: [declaration],
			timestamp: 0,
		});
		const delta = message("d", {
			role: "system",
			content: "remember this",
			sections: { extra: "additional" },
			timestamp: 0,
		});
		const older: CompactionEntry = {
			type: "compaction",
			id: "older",
			parentId: null,
			timestamp,
			summary: "same",
			tokensBefore: 20,
			firstKeptEntryId: "u1",
		};
		const newest = {
			...older,
			id: "newest",
			firstKeptEntryId: "u2",
			details: { readFiles: ["old.ts"], modifiedFiles: [] },
		};
		const entries = branch(
			system,
			user("u1", "first"),
			older,
			delta,
			user("u2", "previously kept"),
			newest,
			assistant("a", "old answer"),
			user("u3", "R".repeat(60)),
		);
		const prepared = prepareCompaction(entries, settings);
		expect(prepared).toMatchObject({
			firstKeptEntryId: "u3",
			previousCompactionId: "newest",
			previousSummary: "same",
			messagesToSummarize: [{ role: "user", content: "previously kept" }, { role: "assistant" }],
			systemMessage: {
				content: expect.stringContaining("remember this"),
				sections: { extra: "additional" },
				toolsAdded: [declaration],
			},
			fileOps: { read: new Set(["old.ts"]) },
		});
		expect(() => validateCompactionAnchor(entries, "u1")).toThrow(/Invalid compaction anchor/);
		const retainNone = { ...newest, firstKeptEntryId: "newest" };
		const resetEntries = branch(
			system,
			user("u1", "first"),
			retainNone,
			user("u2", "after checkpoint"),
			user("u3", "R".repeat(60)),
		);
		expect(prepareCompaction(resetEntries, settings)?.messagesToSummarize).toEqual([
			user("u2", "after checkpoint").message,
		]);
	});

	it("summarizes a caller's folded view and retains raw user input", () => {
		const range = {
			firstEntryId: "a1",
			lastEntryId: "a2",
			message: {
				role: "custom" as const,
				customType: "context_fold",
				content: "folded account",
				timestamp: 0,
				display: false,
			},
		};
		const entries = branch(
			user("u1", "start"),
			assistant("a1", "original text"),
			user("u2", "inside fold"),
			assistant("a2", "more original text"),
			user("u3", "R".repeat(60)),
		);
		const projection = buildSessionProjection(entries, undefined, undefined, [range]);
		const prepared = prepareCompaction(entries, settings, { projection, foldedRanges: [range] });
		expect(prepared).toMatchObject({
			firstKeptEntryId: "u3",
			messagesToSummarize: [user("u1", "start").message, user("u2", "inside fold").message, range.message],
			tokensBefore: estimateRequestTokens({ messages: projection.messages }),
		});
		const cutWithinFold = prepareCompaction(
			entries,
			{ ...settings, keepRecentTokens: 20 },
			{ projection, foldedRanges: [range] },
		);
		expect(cutWithinFold?.firstKeptEntryId).toBe("a1");
		expect(cutWithinFold?.messagesToSummarize).toEqual([user("u1", "start").message]);
	});
});
