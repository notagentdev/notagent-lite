import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSessionEntries, SessionFormatError, SessionJournal, SessionManager } from "../../src/session/index.ts";
import type { OpenSessionFile } from "../../src/session/migrate.ts";
import { readJournalBytes } from "../../src/session/torn-tail.ts";
import { SessionTree } from "../../src/session/tree.ts";
import { assistant, call, epoch, header, jsonl, message, result, timestamp, usage, user } from "./fixtures.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
	link: async () => {
		throw Object.assign(new Error("hard links are unsupported"), { code: "ENOTSUP" });
	},
}));

let directory: string;
let path: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "nal-journal-"));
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
		await journal.close();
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
		await journal.close();
		const reopened = await SessionManager.open(path);
		expect(reopened.getBranch().map((entry) => entry.id)).toEqual(["setup", "one", "two"]);
		await reopened.close();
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
		await journal.close();
	});

	it("publishes without hard links and preserves an existing file on a path collision", async () => {
		const existing = jsonl(header(directory), message("existing", null, user("keep")));
		await writeFile(path, existing);
		const tree = new SessionTree(header(directory));
		const journal = new SessionJournal(tree, path);
		await expect(journal.append([message("new", null, user("new"))])).rejects.toHaveProperty("code", "EEXIST");
		expect(await readFile(path, "utf8")).toBe(existing);
		expect(tree.count).toBe(0);
		expect(await readdir(directory)).toEqual(["session.jsonl"]);
		const newPath = join(directory, "new.jsonl");
		const fresh = new SessionJournal(new SessionTree(header(directory)), newPath);
		await fresh.append([message("new", null, user("new"))]);
		expect(await readFile(newPath, "utf8")).toBe(jsonl(fresh.tree.header, message("new", null, user("new"))));
		await fresh.close();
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
		await journal.close();
	});

	it("fences another process during a failed append and preserves acknowledged records across ownership changes", async () => {
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const write = new SessionJournal(new SessionTree(header(directory)), path, async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			return {
				stat: () => handle.stat(),
				close: () => handle.close(),
				sync: () => handle.sync(),
				async writeFile(data, encoding) {
					if (typeof flags === "number") {
						await handle.writeFile('{"partial":', encoding);
						paused.resolve();
						await resume.promise;
						throw new Error("injected append failure");
					}
					await handle.writeFile(data, encoding);
				},
			};
		});
		const first = message("one", null, user("committed"));
		const second = message("two", "one", user("after failure"));
		await write.append([first]);
		const failed = expect(write.append([second])).rejects.toThrow("injected append failure");
		await paused.promise;
		const source = new URL("../../src/session/index.ts", import.meta.url).href;
		try {
			const { stdout } = await promisify(execFile)(process.execPath, [
				"--input-type=module",
				"-e",
				`
				import { SessionManager } from ${JSON.stringify(source)};
				try {
					const session = await SessionManager.open(process.argv[1]);
					await session.close();
					process.stdout.write("opened");
				} catch (error) {
					process.stdout.write(error.name);
				}
			`,
				path,
			]);
			expect(stdout).toBe("SessionBusyError");
			expect(await SessionManager.preview(path)).toEqual([write.tree.header, first]);
		} finally {
			resume.resolve();
			await failed;
			await write.close();
		}
		const next = await SessionJournal.open(path);
		await next?.append([second]);
		await next?.close();
		expect(await readFile(path, "utf8")).toBe(jsonl(write.tree.header, first, second));
	});

	it("does not roll back records acknowledged by a writer that took over a stale lock", async () => {
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const former = new SessionJournal(new SessionTree(header(directory)), path, async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			return {
				stat: () => handle.stat(),
				close: () => handle.close(),
				sync: () => handle.sync(),
				async writeFile(data, encoding) {
					if (typeof flags === "number") {
						await handle.writeFile('{"partial":', encoding);
						paused.resolve();
						await resume.promise;
						throw new Error("outgoing writer failed");
					}
					await handle.writeFile(data, encoding);
				},
			};
		});
		await former.append([message("prefix", null, user("prefix"))]);
		const rollback = expect(former.append([message("discard", "prefix", user("discard"))])).rejects.toThrow(
			"Could not roll back",
		);
		await paused.promise;
		const source = new URL("../../src/session/index.ts", import.meta.url).href;
		try {
			await utimes(`${path}.lock`, new Date(0), new Date(0));
			const { stdout } = await promisify(execFile)(process.execPath, [
				"--input-type=module",
				"-e",
				`
				import { SessionManager } from ${JSON.stringify(source)};
				const session = await SessionManager.open(process.argv[1]);
				try {
					await session.appendMessage({ role: "user", content: "successor committed", timestamp: ${epoch} });
					process.stdout.write(JSON.stringify(session.getTailRecovery()));
				} finally { await session.close(); }
			`,
				path,
			]);
			expect(JSON.parse(stdout)).toEqual({ line: 3, bytesRemoved: Buffer.byteLength('{"partial":') });
		} finally {
			resume.resolve();
			await rollback;
			await former.close();
		}
		const reopened = await SessionManager.open(path);
		expect(reopened.buildSessionContext().messages).toEqual([user("prefix"), user("successor committed")]);
		await reopened.close();
	});

	it("rechecks the destination at first publication when a file appeared during the temporary write", async () => {
		const occupied = jsonl(header(directory), message("external", null, user("preserve")));
		const journal = new SessionJournal(new SessionTree(header(directory)), path, async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			return {
				stat: () => handle.stat(),
				close: () => handle.close(),
				writeFile: (data, encoding) => handle.writeFile(data, encoding),
				async sync() {
					await handle.sync();
					await writeFile(path, occupied, { flag: "wx" });
				},
			};
		});
		await expect(journal.append([message("first", null, user("would overwrite"))])).rejects.toHaveProperty(
			"code",
			"EEXIST",
		);
		expect(await readFile(path, "utf8")).toBe(occupied);
		expect(await readdir(directory)).toEqual(["session.jsonl"]);
		await journal.close();
	});

	it("waits for fsync on first publication and acknowledges later appends without another fsync", async () => {
		const sync = vi.fn();
		const journal = new SessionJournal(new SessionTree(header(directory)), path, async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			return {
				stat: () => handle.stat(),
				close: () => handle.close(),
				writeFile: (data, encoding) => handle.writeFile(data, encoding),
				async sync() {
					sync();
					await handle.sync();
				},
			};
		});
		await journal.append([message("one", null, user("first"))]);
		expect(sync).toHaveBeenCalledTimes(1);
		await journal.append([message("two", "one", user("second"))]);
		expect(sync).toHaveBeenCalledTimes(1);
		await journal.close();
	});

	it("reopens after a writer stops mid-record and reports the exact cut under its stale lock", async () => {
		const contents = jsonl(header(directory), message("one", null, user("first")));
		const part = Buffer.concat([Buffer.from('{"message":{"content":"'), Buffer.from("😀").subarray(0, 2)]);
		await writeFile(path, Buffer.concat([Buffer.from(contents), part]));
		const lock = `${path}.lock`;
		await mkdir(lock);
		await utimes(lock, new Date(0), new Date(0));
		expect(await SessionManager.preview(path)).toHaveLength(2);
		expect((await readFile(path)).length).toBe(Buffer.byteLength(contents) + part.length);
		const manager = await SessionManager.open(path);
		expect(manager.getTailRecovery()).toEqual({ line: 3, bytesRemoved: part.length });
		expect(await readFile(path, "utf8")).toBe(contents);
		await manager.appendMessage(user("second"));
		await manager.close();
		const reopened = await SessionManager.open(path);
		expect(reopened.buildSessionContext().messages).toEqual([user("first"), user("second")]);
		expect(reopened.getTailRecovery()).toBeUndefined();
		await reopened.close();
	});

	it("recognizes every incomplete byte prefix of an encoded record, including escaped and multibyte strings", () => {
		const prefix = Buffer.from(jsonl(header(directory)));
		const complete = Buffer.from(
			JSON.stringify({
				type: "custom",
				data: [true, false, null, -12.4, 1.23e-24, { message: 'quote " backslash \\ tab \t line \n emoji 😀' }],
			}),
		);
		for (let length = 1; length < complete.length; length++) {
			const candidate = Buffer.concat([prefix, complete.subarray(0, length)]);
			expect(readJournalBytes(candidate), `prefix length ${length}`).toMatchObject({
				keptBytes: prefix.length,
				line: 2,
			});
		}
		const record = Buffer.concat([prefix, complete]);
		expect(readJournalBytes(record)).toMatchObject({ keptBytes: record.length });
	});

	it("persists a detached payload even when a caller reuses a queued append object", async () => {
		const journal = new SessionJournal(new SessionTree(header(directory)), path);
		const original = user("journal input");
		const writing = journal.append([message("one", null, original)]);
		original.content = "changed";
		await writing;
		await journal.close();
		const manager = await SessionManager.open(path);
		const input = user("manager input");
		const pending = manager.appendMessage(input);
		input.content = "changed again";
		await pending;
		const data = { nested: [1] };
		const custom = manager.appendCustomEntry("payload", data);
		data.nested.push(2);
		expect(manager.getEntry(await custom)).toMatchObject({ data: { nested: [1] } });
		expect(manager.buildSessionContext().messages).toEqual([user("journal input"), user("manager input")]);
		await manager.close();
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
		expect(journal?.recovery).toBeUndefined();
		await journal?.close();
	});
});

describe("NUL bytes at the end of a session file", () => {
	const one = message("one", null, user("first"));
	const two = message("two", "one", user("next"));
	const nul = "\0".repeat(4096);
	it.each([
		["after a complete line", jsonl(two), ["one", "two"]],
		["after a line without its end", jsonl(two).trimEnd(), ["one", "two"]],
		["after a cut line", jsonl(two).slice(0, 40), ["one"]],
	])("are removed %s", async (...[, last, kept]) => {
		await writeFile(path, jsonl(header(directory), one) + last + nul);
		expect((await SessionManager.list(directory, directory)).map(({ path }) => path)).toEqual([path]);
		const session = await SessionManager.open(path);
		expect(session.getBranch().map(({ id }) => id)).toEqual(kept);
		expect(session.getTailRecovery()?.bytesRemoved).toBeGreaterThanOrEqual(nul.length);
		await session.appendMessage(user("continued"));
		await session.close();
		const text = await readFile(path, "utf8");
		expect(text).not.toContain("\0");
		expect(text.trimEnd().split("\n")).toHaveLength(kept.length + 2);
	});
});

describe("validation and migration", () => {
	it.each([
		["malformed unterminated record", '{"type":invalid', 3, "invalid JSON"],
		[
			"interior corruption",
			`{"type":"message"\n${jsonl(message("two", "one", user("valid after")))}`,
			3,
			"invalid JSON",
		],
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
		await manager.close();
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
		await restored.close();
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

	it.each([
		[
			"user with a tool block",
			{ ...message("bad", "valid", user("")), message: { ...user(""), content: call("x").content } },
		],
		[
			"assistant without usage",
			{ ...message("bad", "valid", assistant()), message: { ...assistant(), usage: undefined } },
		],
		[
			"assistant without a stop reason",
			{ ...message("bad", "valid", assistant()), message: { ...assistant(), stopReason: undefined } },
		],
		[
			"assistant with invalid tool arguments",
			{
				...message("bad", "valid", call("x")),
				message: { ...call("x"), content: [{ type: "toolCall", id: "x", name: "read", arguments: [] }] },
			},
		],
		[
			"result without a tool name",
			{ ...message("bad", "valid", result("x")), message: { ...result("x"), toolName: undefined } },
		],
		[
			"result with thinking",
			{
				...message("bad", "valid", result("x")),
				message: { ...result("x"), content: [{ type: "thinking", thinking: "x" }] },
			},
		],
		[
			"usage record without complete costs",
			{
				type: "usage",
				id: "bad",
				parentId: "valid",
				timestamp,
				provider: "anthropic",
				model: "claude",
				kind: "request",
				usage: { ...usage, cost: {} },
			},
		],
		[
			"usage record with non-finite values",
			{
				type: "usage",
				id: "bad",
				parentId: "valid",
				timestamp,
				provider: "anthropic",
				model: "claude",
				kind: "request",
				usage: { ...usage, input: Infinity },
			},
		],
	])("rejects %s at its physical line while opening", async (scenario, invalid) => {
		await writeFile(path, jsonl(header(directory), message("valid", null, user("valid")), invalid));
		await expect(SessionManager.open(path), scenario).rejects.toMatchObject({ name: "SessionFormatError", line: 3 });
	});

	it.each([2, 3])(
		"validates inactive references before opening a v%s journal or publishing migration",
		async (version) => {
			for (const invalid of [
				{ type: "compaction", firstKeptEntryId: "sibling", tokensBefore: 50, summary: "bad cut" },
				{ type: "context_edit", targetId: "sibling", replacement: { content: "bad edit" } },
				{ type: "branch_summary", fromId: "absent", summary: "bad summary source" },
				{ type: "label", targetId: "active", label: "forward label" },
			]) {
				const before = jsonl(
					{ ...header(directory), version },
					message("base", null, user("base")),
					message("sibling", "base", user("sibling")),
					{ ...invalid, id: "inactive", parentId: "base", timestamp },
					message("active", "base", user("active")),
				);
				await writeFile(path, before);
				await expect(SessionManager.open(path)).rejects.toMatchObject({ name: "SessionFormatError", line: 4 });
				expect(await readFile(path, "utf8")).toBe(before);
				expect(await readdir(directory)).toEqual(["session.jsonl"]);
			}
		},
	);

	it("rejects a backward retained floor on an inactive branch at load", async () => {
		await writeFile(
			path,
			jsonl(
				header(directory),
				message("discarded", null, user("discarded")),
				message("retained", "discarded", user("retained")),
				{
					type: "compaction",
					id: "cut",
					parentId: "retained",
					timestamp,
					firstKeptEntryId: "retained",
					summary: "valid",
					tokensBefore: 20,
				},
				{
					type: "compaction",
					id: "backward",
					parentId: "cut",
					timestamp,
					firstKeptEntryId: "discarded",
					summary: "invalid",
					tokensBefore: 20,
				},
				message("sibling", "cut", user("sibling")),
			),
		);
		await expect(SessionManager.open(path)).rejects.toMatchObject({
			name: "SessionFormatError",
			line: 5,
			message: expect.stringContaining("retained floor"),
		});
	});

	it("keeps an interrupted call pending when loading older conversational messages after it", async () => {
		await writeFile(
			path,
			jsonl(
				header(directory),
				message("assistant", null, call("open")),
				message("later", "assistant", user("written by an older version")),
			),
		);
		const manager = await SessionManager.open(path);
		expect(manager.pendingToolCalls()).toMatchObject([{ assistantEntryId: "assistant", toolCall: { id: "open" } }]);
		await manager.appendMessage({ ...result("open"), isError: true });
		expect(manager.pendingToolCalls()).toEqual([]);
		await manager.close();
	});

	it("projects identical timestamps across process timezones", async () => {
		const naive = "2026-01-01T00:00:00";
		const journal = jsonl(
			{ ...header(directory), timestamp: naive },
			{
				type: "custom_message",
				id: "entry",
				parentId: null,
				timestamp: naive,
				customType: "fixture",
				content: "visible",
				display: false,
			},
		);
		await writeFile(path, journal);
		expect(parseSessionEntries(journal).map((entry) => Date.parse(entry.timestamp))).toEqual([epoch, epoch]);
		const source = new URL("../../src/session/index.ts", import.meta.url).href;
		const program = `
			import { SessionManager } from ${JSON.stringify(source)};
			const session = await SessionManager.open(process.argv[1]);
			try { process.stdout.write(String(session.buildSessionContext().messages[0].timestamp)); }
			finally { await session.close(); }
		`;
		for (const TZ of ["UTC", "Europe/Berlin"]) {
			const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program, path], {
				env: { ...process.env, TZ },
			});
			expect(stdout).toBe(String(epoch));
		}
	});

	it("rejects an unsupported future version without rewriting its bytes", async () => {
		const before = jsonl({ ...header(directory), version: 4 });
		await writeFile(path, before);
		await expect(SessionManager.open(path)).rejects.toBeInstanceOf(SessionFormatError);
		expect(await readFile(path, "utf8")).toBe(before);
	});
});
