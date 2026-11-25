import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionFormatError, SessionJournal, SessionManager } from "../../src/session/index.ts";
import type { OpenSessionFile } from "../../src/session/migrate.ts";
import { SessionTree } from "../../src/session/tree.ts";
import { epoch, header, jsonl, message, timestamp, user } from "./fixtures.ts";

let directory: string;
let path: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "bpi-journal-"));
	path = join(directory, "session.jsonl");
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

function failOnWrite(shouldFail: (flags: string | number) => boolean): OpenSessionFile {
	return async (name, flags, mode) => {
		const handle = await open(name, flags, mode);
		return {
			stat: () => handle.stat(),
			close: () => handle.close(),
			sync: () => handle.sync(),
			async writeFile(data, options) {
				if (shouldFail(flags)) {
					await handle.writeFile('{"partial":"', "utf8");
					throw new Error("injected write failure");
				}
				await handle.writeFile(data, options);
			},
		};
	};
}

describe("asynchronous journal", () => {
	it("defers setup, publishes the header and setup with the first user, and serializes later batches in call order", async () => {
		const tree = new SessionTree(header(directory));
		const journal = new SessionJournal(tree, path);
		const setup = {
			type: "thinking_level_change",
			id: "setup",
			parentId: null,
			timestamp,
			thinkingLevel: "low",
		} as const;
		await journal.append([setup]);
		expect(tree.leafId).toBe("setup");
		await expect(readFile(path)).rejects.toHaveProperty("code", "ENOENT");

		const one = message("one", "setup", user("hello"));
		const two = message("two", "one", user("next"));
		const three = message("three", "two", user("third"));
		const first = journal.append([one, two]);
		const second = journal.append([three]);
		expect(tree.leafId).toBe("setup");
		await Promise.all([first, second]);
		expect(await readFile(path, "utf8")).toBe(jsonl(tree.header, setup, one, two, three));
		expect(tree.leafId).toBe("three");
	});

	it("keeps a failed initial write invisible and retries after rejecting the queued dependents", async () => {
		const tree = new SessionTree(header(directory));
		let fail = true;
		const journal = new SessionJournal(
			tree,
			path,
			failOnWrite(() => fail),
		);
		await journal.append([{ type: "session_info", id: "setup", parentId: null, timestamp, name: "prepared" }]);
		const one = message("one", "setup", user("hello"));
		const two = message("two", "one", user("next"));
		const first = journal.append([one]);
		const second = journal.append([two]);
		const settled = await Promise.allSettled([first, second]);
		expect(settled.map((item) => item.status)).toEqual(["rejected", "rejected"]);
		expect(tree.leafId).toBe("setup");
		expect(await readdir(directory)).toEqual([]);
		fail = false;
		await expect(journal.append([one])).rejects.toThrow("injected write failure");
		await journal.recover();
		await journal.append([one]);
		await journal.append([two]);
		expect((await SessionManager.open(path)).getBranch().map((entry) => entry.id)).toEqual(["setup", "one", "two"]);
	});

	it("rolls back a torn append, blocks later writes, and recovers at the previous offset", async () => {
		const tree = new SessionTree(header(directory));
		let fail = true;
		const journal = new SessionJournal(
			tree,
			path,
			failOnWrite((flags) => typeof flags === "number" && fail),
		);
		const one = message("one", null, user("first 😀"));
		const two = message("two", "one", user("second"));
		const three = message("three", "two", user("third"));
		await journal.append([one]);
		const settled = await Promise.allSettled([journal.append([two]), journal.append([three])]);
		expect(settled.map((item) => item.status)).toEqual(["rejected", "rejected"]);
		expect(await readFile(path, "utf8")).toBe(jsonl(tree.header, one));
		expect(tree.getEntries()).toEqual([one]);
		fail = false;
		const recovery = journal.recover();
		const retry = journal.append([two, three]);
		await Promise.all([recovery, retry]);
		expect(await readFile(path, "utf8")).toBe(jsonl(tree.header, one, two, three));
	});

	it("preserves an existing file on an initial path collision", async () => {
		const existing = jsonl(header(directory), message("existing", null, user("keep")));
		await writeFile(path, existing);
		const tree = new SessionTree(header(directory));
		const journal = new SessionJournal(tree, path);
		await expect(journal.append([message("new", null, user("new"))])).rejects.toHaveProperty("code", "EEXIST");
		expect(await readFile(path, "utf8")).toBe(existing);
		expect(tree.count).toBe(0);
		expect(await readdir(directory)).toEqual(["session.jsonl"]);
	});

	it("allows cancellation before publishing the initial file without blocking new writes", async () => {
		const cancellation = new AbortController();
		const tree = new SessionTree(header(directory));
		const journal = new SessionJournal(tree, path, async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			return {
				stat: () => handle.stat(),
				close: () => handle.close(),
				writeFile: (data, options) => handle.writeFile(data, options),
				async sync() {
					await handle.sync();
					cancellation.abort();
				},
			};
		});
		const one = message("one", null, user("first"));
		await expect(journal.append([one], undefined, cancellation.signal)).rejects.toHaveProperty("name", "AbortError");
		expect(tree.count).toBe(0);
		expect(await readdir(directory)).toEqual([]);
		await journal.append([one]);
		expect(tree.count).toBe(1);
	});

	it("accepts a complete final record without a newline and appends a separator", async () => {
		const one = message("one", null, user("first"));
		const two = message("two", "one", user("next"));
		const contents = jsonl(header(directory), one);
		await writeFile(path, contents.trimEnd());
		const journal = await SessionJournal.open(path);
		expect(journal).toBeDefined();
		await journal?.append([two]);
		expect(await readFile(path, "utf8")).toBe(contents + jsonl(two));
	});
});

describe("validation and migration", () => {
	it.each([
		["torn record", '{"type":"message"', 3, "invalid JSON"],
		["malformed entry", jsonl({ type: "custom" }).trimEnd(), 3, "invalid entry"],
		["duplicate ID", jsonl(message("one", null, user("duplicate"))).trimEnd(), 3, "duplicate"],
		["unknown parent", jsonl(message("two", "missing", user("unlinked"))).trimEnd(), 3, "unknown"],
		["self cycle", jsonl(message("two", "two", user("cycle"))).trimEnd(), 3, "cyclic"],
		[
			"multi-entry cycle",
			jsonl(message("two", "three", user("cycle")), message("three", "two", user("cycle"))).trimEnd(),
			3,
			"cyclic",
		],
	])(
		"reports the physical line of a %s and refuses to replace the active session",
		async (scenario, suffix, line, reason) => {
			const stable = SessionManager.inMemory(directory);
			const leaf = await stable.appendMessage(user("keep me"));
			await writeFile(path, jsonl(header(directory), message("one", null, user("valid"))) + suffix);
			await expect(stable.setSessionFile(path)).rejects.toMatchObject({
				name: "SessionFormatError",
				line,
				message: expect.stringContaining(reason),
			});
			expect(stable.getLeafId()).toBe(leaf);
			expect(stable.getEntries()).toHaveLength(1);
			expect(await readFile(path, "utf8")).toContain(suffix);
		},
	);

	it("replaces a legacy journal only after a complete successful migration", async () => {
		const v1Header = { ...header(directory), version: undefined };
		const before = jsonl(
			v1Header,
			{ type: "message", timestamp, message: user("first") },
			{ type: "message", timestamp, message: { role: "hookMessage", content: "injected", timestamp: epoch } },
			{ type: "compaction", timestamp, firstKeptEntryIndex: 2, tokensBefore: 100, summary: "older entries" },
		);
		await writeFile(path, before);
		await expect(
			SessionJournal.open(
				path,
				failOnWrite(() => true),
			),
		).rejects.toThrow("injected write failure");
		expect(await readFile(path, "utf8")).toBe(before);
		expect(await readdir(directory)).toEqual(["session.jsonl"]);

		const manager = await SessionManager.open(path);
		expect(manager.getHeader().version).toBe(3);
		const migrated = manager.getEntries();
		expect(migrated[1]).toMatchObject({ parentId: migrated[0]?.id, message: { role: "custom" } });
		expect(migrated[2]).toMatchObject({ parentId: migrated[1]?.id, firstKeptEntryId: migrated[1]?.id });
		expect(manager.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"compactionSummary",
			"custom",
		]);
		expect(await readFile(path, "utf8")).toBe(jsonl(manager.getHeader(), ...migrated));
		expect(await readdir(directory)).toEqual(["session.jsonl"]);
	});

	it("migrates version two hook messages while preserving IDs and branches", async () => {
		await writeFile(
			path,
			jsonl(
				{ ...header(directory), version: 2 },
				message("root", null, user("root")),
				message("left", "root", user("left")),
				{
					type: "message",
					id: "right",
					parentId: "root",
					timestamp,
					message: {
						role: "hookMessage",
						customType: "old-hook",
						content: "right",
						display: false,
						timestamp: epoch,
					},
				},
			),
		);
		const restored = await SessionManager.open(path);
		expect(restored.getChildren("root").map((entry) => entry.id)).toEqual(["left", "right"]);
		expect(restored.buildSessionContext().messages.at(-1)).toMatchObject({
			role: "custom",
			customType: "old-hook",
			display: false,
		});
	});

	it("reports an invalid legacy compaction anchor before replacing the original bytes", async () => {
		const before = jsonl({ ...header(directory), version: 2 }, message("one", null, user("before")), {
			type: "compaction",
			id: "cut",
			parentId: "one",
			timestamp,
			firstKeptEntryId: "missing",
			tokensBefore: 100,
			summary: "bad cut",
		});
		await writeFile(path, before);
		await expect(SessionManager.open(path)).rejects.toMatchObject({
			name: "SessionFormatError",
			line: 3,
			message: expect.stringContaining("invalid firstKeptEntryId"),
		});
		expect(await readFile(path, "utf8")).toBe(before);
		expect(await readdir(directory)).toEqual(["session.jsonl"]);
	});

	it("rejects an unsupported future version without rewriting its bytes", async () => {
		const before = jsonl({ ...header(directory), version: 4 });
		await writeFile(path, before);
		await expect(SessionManager.open(path)).rejects.toBeInstanceOf(SessionFormatError);
		expect(await readFile(path, "utf8")).toBe(before);
	});
});
