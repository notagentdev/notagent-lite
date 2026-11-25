import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDefaultSessionDir,
	parseSessionEntries,
	SessionManager,
	type SessionManagerStatic,
} from "../../src/session/index.ts";
import { assistant, epoch, header, message, requireFile, timestamp, usage, user } from "./fixtures.ts";

let directory: string;
let cwd: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "bpi-manager-"));
	cwd = join(directory, "project");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(directory, { force: true, recursive: true });
});

describe("pi format and session lifecycle", () => {
	it("exposes the async contract and writes a branch summary before resolving", async () => {
		const factory: SessionManagerStatic = SessionManager;
		const manager = factory.create(cwd, directory);
		const path = requireFile(manager);
		const root = await manager.appendMessage(user("root"));
		await manager.appendMessage(user("abandoned"));
		const summary = await manager.branchWithSummary(root, "summary");

		const opened = await factory.open(path);
		expect(opened.getLeafEntry()).toMatchObject({ id: summary, parentId: root, type: "branch_summary" });
		expect(opened).not.toHaveProperty("_persist");
	});

	it("writes documented pi v3 records and reads them back with immutable committed entries", async () => {
		const session = SessionManager.create(cwd, directory, { id: "compatible-demo" });
		const path = requireFile(session);
		await session.appendModelChange("anthropic", "claude");
		const prompt = user("hello");
		const first = session.appendMessage(prompt);
		const second = session.appendMessage(assistant());
		expect(session.getEntryCount()).toBe(1);
		const [userId, assistantId] = await Promise.all([first, second]);
		prompt.content = "discard this mutation";
		await session.appendThinkingLevelChange("high");
		const usageEntry = await session.appendUsage("cache_warm", "anthropic", "claude", usage, "usage note");

		expect(basename(path)).toMatch(/^\d{4}-\d{2}-\d{2}T[\d-]+Z_compatible-demo\.jsonl$/);
		const raw = await readFile(path, "utf8");
		const lines = raw
			.trimEnd()
			.split("\n")
			.map((line): unknown => JSON.parse(line));
		expect(lines).toMatchObject([
			{ type: "session", version: 3, id: "compatible-demo", cwd },
			{ type: "model_change", parentId: null, provider: "anthropic", modelId: "claude" },
			{ type: "message", id: userId, message: { role: "user", content: "hello", timestamp: epoch } },
			{ type: "message", id: assistantId, parentId: userId, message: { role: "assistant", model: "claude", usage } },
			{ type: "thinking_level_change", parentId: assistantId, thinkingLevel: "high" },
			{ type: "usage", id: usageEntry.id, kind: "cache_warm", note: "usage note", usage },
		]);
		const reloaded = await SessionManager.open(path);
		expect(reloaded.getCwd()).toBe(cwd);
		expect(reloaded.getEntries()).toEqual(session.getEntries());
		expect(parseSessionEntries(raw)).toEqual([session.getHeader(), ...session.getEntries()]);
		expect(reloaded.buildSessionContext()).toEqual(session.buildSessionContext());

		const committed = session.getEntry(assistantId);
		expect(committed).toBe(session.getBranch()[2]);
		expect(committed).toBe(session.getChildren(userId)[0]);
		expect(Object.isFrozen(session.getHeader())).toBe(true);
		expect(committed?.type).toBe("message");
		if (committed?.type !== "message" || committed.message.role !== "assistant") throw new Error("Expected assistant");
		expect(Object.isFrozen(committed.message.content[0])).toBe(true);
		expect(Object.isFrozen(committed.message.usage.cost)).toBe(true);
		expect(Reflect.set(committed.message.usage.cost, "total", 99)).toBe(false);
		expect(Object.isFrozen(usageEntry)).toBe(true);
	});

	it("reads a hand-written pi v3 fixture with multiple roots and serializes identical context across loads", async () => {
		const path = join(directory, "pi.jsonl");
		const raw = [
			`{"type":"session","version":3,"id":"handwritten","timestamp":"2026-01-01T00:00:00.000Z","cwd":${JSON.stringify(cwd)}}`,
			'{"type":"message","id":"a1","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"left root","timestamp":1767225601000}}',
			'{"type":"message","id":"b1","parentId":null,"timestamp":"2026-01-01T00:00:02Z","message":{"role":"system","content":"Instructions","timestamp":1767225602000}}',
			'{"type":"message","id":"b2","parentId":"b1","timestamp":"2026-01-01T00:00:03Z","message":{"role":"user","content":"active root","timestamp":1767225603000}}',
			'{"type":"branch_summary","id":"b3","parentId":"b2","timestamp":"2026-01-01T00:00:04Z","fromId":"a1","summary":"Made another root"}',
			'{"type":"custom_message","id":"b4","parentId":"b3","timestamp":"2026-01-01T00:00:05Z","customType":"fixture","content":"hello","display":false,"details":{"a":1}}',
		];
		const contents = `${raw.join("\n")}\n`;
		await writeFile(path, contents);
		const first = await SessionManager.open(path);
		const second = await SessionManager.open(path);
		expect(first.getTree().map((node) => node.entry.id)).toEqual(["a1", "b1"]);
		expect(first.getBranch().map((entry) => entry.id)).toEqual(["b1", "b2", "b3", "b4"]);
		expect(first.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"branchSummary",
			"custom",
		]);
		expect(JSON.stringify(first.buildSessionContext())).toBe(JSON.stringify(second.buildSessionContext()));
		expect(await readFile(path, "utf8")).toBe(contents);
	});

	it("fences its queued writes when reopening the same path and refuses to append from a stale manager", async () => {
		const manager = SessionManager.create(cwd, directory);
		const path = requireFile(manager);
		await manager.appendMessage(user("one"));
		const stale = await SessionManager.open(path);
		const two = manager.appendMessage(user("two"));
		const reload = manager.setSessionFile(path);
		const [twoId] = await Promise.all([two, reload]);
		expect(manager.getLeafId()).toBe(twoId);
		await expect(stale.appendMessage(user("from stale state"))).rejects.toThrow("changed on disk");
		expect(stale.getEntries()).toHaveLength(1);
		await stale.setSessionFile(path);
		await stale.appendMessage(user("three"));
		expect((await SessionManager.open(path)).buildSessionContext().messages).toEqual([
			user("one"),
			user("two"),
			user("three"),
		]);
	});

	it("forks the full journal from disk with a new cwd and parent path", async () => {
		const manager = SessionManager.create(cwd, directory);
		const root = await manager.appendMessage(user("one"));
		const previous = await manager.appendMessage(user("two"));
		const source = requireFile(manager);
		const external = await SessionManager.open(source);
		external.branch(root);
		const newest = await external.appendMessage(user("other branch"));
		const fork = await SessionManager.forkFrom(source, join(directory, "another"), directory, { id: "forked" });
		expect(fork.getHeader()).toMatchObject({ id: "forked", cwd: join(directory, "another"), parentSession: source });
		expect(fork.getChildren(root).map((entry) => entry.id)).toEqual([previous, newest]);
		expect(fork.getLeafId()).toBe(newest);
		expect(fork.getEntries()).toEqual((await SessionManager.open(source)).getEntries());
	});

	it("handles explicit empty and missing files, and resets the identity on new session", async () => {
		const empty = join(directory, "empty.jsonl");
		const missing = join(directory, "missing.jsonl");
		await writeFile(empty, "");
		const preexisting = await SessionManager.open(empty, undefined, cwd);
		expect(parseSessionEntries(await readFile(empty, "utf8"))).toEqual([preexisting.getHeader()]);

		const manager = await SessionManager.open(missing, undefined, cwd);
		expect(manager.isPersisted()).toBe(true);
		await manager.appendCustomEntry("settings", { on: true });
		await expect(readFile(missing)).rejects.toHaveProperty("code", "ENOENT");
		await manager.appendMessage(assistant());
		expect((await SessionManager.open(missing)).getEntries()).toHaveLength(2);
		const fresh = manager.newSession({ id: "fresh" });
		expect(manager.getSessionId()).toBe("fresh");
		expect(manager.getEntryCount()).toBe(0);
		expect(manager.getLeafId()).toBeNull();
		expect(fresh).not.toBe(missing);
		expect(() => manager.newSession({ id: "../escape" })).toThrow("Session ID");
		expect(manager.getSessionId()).toBe("fresh");
	});
});

describe("branching and metadata", () => {
	it("branches, resets to a new root, overlays branch summaries, and resolves global labels and names", async () => {
		const manager = SessionManager.inMemory(cwd, { id: "memory" });
		const first = await manager.appendMessage(user("root"));
		const left = await manager.appendMessage(user("left"));
		await manager.appendLabelChange(first, "checkpoint");
		manager.branch(first);
		const right = await manager.appendMessage(user("right"));
		expect(manager.getChildren(first).map((entry) => entry.id)).toEqual([left, right]);
		expect(manager.getLabel(first)).toBe("checkpoint");
		expect(manager.getTree()[0]).toMatchObject({ label: "checkpoint", labelTimestamp: expect.any(String) });
		await manager.appendLabelChange(first, "");
		expect(manager.getLabel(first)).toBeUndefined();
		await manager.appendSessionInfo("  named   ");
		expect(manager.getSessionName()).toBe("named");
		await manager.appendSessionInfo(" ");
		expect(manager.getSessionName()).toBeUndefined();

		const oldLeaf = manager.getLeafId();
		await manager.branchWithSummary(left, "abandoned right");
		expect(manager.getLeafEntry()).toMatchObject({ type: "branch_summary", parentId: left, fromId: oldLeaf });
		expect(manager.buildSessionContext().messages.at(-1)).toMatchObject({
			role: "branchSummary",
			summary: "abandoned right",
		});
		manager.resetLeaf();
		expect(manager.buildContextEntries()).toEqual([]);
		await manager.appendMessage(user("second root"));
		expect(manager.getLeafEntry()?.parentId).toBeNull();
		expect(manager.getTree()).toHaveLength(2);
		expect(manager.isPersisted()).toBe(false);
		expect(manager.getSessionFile()).toBeUndefined();
	});

	it("checks cancellation and stale summary plans before moving the leaf", async () => {
		const manager = SessionManager.inMemory(cwd);
		const first = await manager.appendMessage(user("root"));
		const leaf = await manager.appendMessage(user("leaf"));
		const cancellation = new AbortController();
		const summary = manager.branchWithSummary(first, "cancelled", undefined, undefined, undefined, cancellation.signal);
		cancellation.abort();
		await expect(summary).rejects.toHaveProperty("name", "AbortError");
		expect(manager.getLeafId()).toBe(leaf);
		expect(() => manager.branch(first, cancellation.signal)).toThrow();
		expect(() => manager.resetLeaf(cancellation.signal)).toThrow();
		const queued = manager.appendMessage(user("changed"));
		const stale = manager.branchWithSummary(first, "stale");
		await expect(stale).rejects.toThrow("Active branch changed");
		expect(manager.getLeafId()).toBe(await queued);
		expect(manager.getEntryCount()).toBe(3);
	});

	it("extracts a branch from current bytes, including resolved labels applied from elsewhere", async () => {
		const manager = SessionManager.create(cwd, directory);
		const root = await manager.appendMessage(user("root"));
		const left = await manager.appendMessage(user("left"));
		const source = requireFile(manager);
		const external = await SessionManager.open(source);
		external.branch(root);
		const right = await external.appendMessage(user("right"));
		await external.appendLabelChange(left, "external label");
		const branched = await manager.createBranchedSession(left);
		expect(branched).not.toBe(source);
		expect(manager.getHeader().parentSession).toBe(source);
		expect(manager.getEntry(right)).toBeUndefined();
		expect(manager.getLabel(left)).toBe("external label");
		expect(manager.buildSessionContext().messages).toEqual([user("root"), user("left")]);
		expect((await SessionManager.open(requireFile(manager))).getLabel(left)).toBe("external label");
	});

	it("redirects a retained compaction anchor when extracting a branch without its old label records", async () => {
		const manager = SessionManager.create(cwd, directory);
		const root = await manager.appendMessage(user("discarded"));
		const label = await manager.appendLabelChange(root, "bookmark");
		const retained = await manager.appendMessage(user("retained"));
		const checkpoint = await manager.appendCompaction("pruned", label, 123);
		await manager.createBranchedSession(checkpoint);
		expect(manager.getEntry(label)).toBeUndefined();
		expect(manager.getEntry(checkpoint)).toMatchObject({ parentId: retained, firstKeptEntryId: retained });
		expect(manager.getLabel(root)).toBe("bookmark");
		expect(manager.buildSessionContext().messages.at(-1)).toEqual(user("retained"));
	});

	it("recovers from an initial write failure without publishing an entry to the projection", async () => {
		const manager = SessionManager.create(cwd, directory);
		const path = requireFile(manager);
		const setup = await manager.appendThinkingLevelChange("medium");
		const before = manager.buildSessionProjection();
		await writeFile(path, "occupied");
		const attempts = await Promise.allSettled([
			manager.appendMessage(user("failed")),
			manager.appendMessage(user("dependent")),
		]);
		expect(attempts.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
		expect(manager.getLeafId()).toBe(setup);
		expect(manager.buildSessionProjection()).toBe(before);
		expect(await readFile(path, "utf8")).toBe("occupied");
		await rm(path);
		await manager.recover();
		await manager.appendMessage(user("retried"));
		expect((await SessionManager.open(path)).buildSessionContext()).toEqual({
			messages: [user("retried")],
			thinkingLevel: "medium",
			model: null,
		});
	});

	it("switches an in-memory session to the extracted branch without creating a file", async () => {
		const manager = SessionManager.inMemory(cwd, { id: "original" }, [
			header(cwd),
			message("root", null, user("root")),
		]);
		const left = await manager.appendMessage(user("left"));
		manager.branch("root");
		const right = await manager.appendMessage(user("right"));
		expect(await manager.createBranchedSession(left)).toBeUndefined();
		expect(manager.getSessionId()).not.toBe("pi-session");
		expect(manager.getEntries().map((entry) => entry.id)).toEqual(["root", left]);
		expect(manager.getEntry(right)).toBeUndefined();
	});
});

describe("session discovery", () => {
	it("lists metadata, filters custom directories by cwd, supports exact IDs and resumes by file activity", async () => {
		const old = SessionManager.create(cwd, directory, { id: "old" });
		await old.appendMessage(user("old body", epoch + 100));
		await old.appendSessionInfo("Old name");
		const other = SessionManager.create(join(directory, "other"), directory, { id: "other" });
		await other.appendMessage(user("wrong project", epoch + 400));
		const recent = SessionManager.create(cwd, directory, { id: "recent" });
		await recent.appendMessage(user("recent body", epoch + 300));
		await recent.appendMessage(assistant());
		await utimes(requireFile(old), new Date(timestamp), new Date(timestamp));
		await utimes(requireFile(other), new Date(timestamp), new Date(epoch + 1000000));
		await utimes(requireFile(recent), new Date(timestamp), new Date(epoch + 100));
		await writeFile(join(directory, "bad.jsonl"), "broken");
		const progress = vi.fn();

		const sessions = await SessionManager.list(cwd, directory, progress);
		expect(sessions.map((session) => session.id)).toEqual(["recent", "old"]);
		expect(sessions[0]).toMatchObject({
			messageCount: 2,
			firstMessage: "recent body",
			allMessagesText: "recent body answer",
		});
		expect(sessions[1]).toMatchObject({ name: "Old name", messageCount: 1 });
		expect(progress).toHaveBeenLastCalledWith(4, 4, sessions);
		expect((await SessionManager.listAll(directory)).map((session) => session.id)).toEqual(["other", "recent", "old"]);
		expect(await SessionManager.findById(cwd, "old", directory)).toBe(requireFile(old));
		expect(await SessionManager.findById(cwd, "other", directory)).toBeUndefined();
		expect((await SessionManager.continueRecent(cwd, directory)).getSessionId()).toBe("recent");
		expect((await SessionManager.continueRecent(join(directory, "empty"), directory)).getEntryCount()).toBe(0);
		await expect(SessionManager.list(cwd, directory, undefined, AbortSignal.abort())).rejects.toHaveProperty(
			"name",
			"AbortError",
		);
	});

	it("stores sessions in pi-style encoded working directories under the configured agent directory", async () => {
		const agent = join(directory, "agent");
		vi.stubEnv("BPI_AGENT_DIR", agent);
		const session = SessionManager.create(cwd);
		const encoded = resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-");
		expect(session.getSessionDir()).toBe(join(agent, "sessions", `--${encoded}--`));
		expect(session.getSessionDir()).toBe(getDefaultSessionDir(cwd));
		expect(session.usesDefaultSessionDir()).toBe(true);
		await session.appendMessage(user("discover me"));
		await mkdir(join(agent, "sessions", "unused"));
		expect(await SessionManager.listAll()).toMatchObject([{ id: session.getSessionId(), cwd }]);
	});
});
