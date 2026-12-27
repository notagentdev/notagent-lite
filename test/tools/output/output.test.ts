import { access, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { spawnOwned } from "../../../src/process/index.ts";
import {
	consumeOutput,
	formatSize,
	OutputAccumulator,
	truncateHead,
	truncateLine,
	truncateTail,
} from "../../../src/tools/output/index.ts";

test("matches pi's line counts, complete head lines and UTF-8 tail boundaries", () => {
	expect(truncateHead("one\n二\n", { maxLines: 1 })).toMatchObject({
		content: "one",
		truncated: true,
		truncatedBy: "lines",
		totalLines: 2,
		totalBytes: 8,
		outputLines: 1,
	});
	expect(truncateHead("é\n", { maxBytes: 1 })).toMatchObject({
		content: "",
		truncatedBy: "bytes",
		firstLineExceedsLimit: true,
	});
	expect(truncateTail("xxxxxx漢\n\n", { maxBytes: 5 })).toMatchObject({
		content: "x漢\n",
		lastLinePartial: true,
		outputLines: 2,
		totalLines: 2,
		outputBytes: 5,
	});
	expect(truncateTail("x\n", { maxBytes: 1 })).toMatchObject({ content: "x", truncated: true, truncatedBy: "lines" });
	expect(truncateTail("x\n")).toMatchObject({ content: "x\n", totalLines: 1, truncated: false });
	expect(truncateLine("a😺b", 2)).toEqual({ text: "a... [truncated]", wasTruncated: true });
	expect(formatSize(1024 * 1024)).toBe("1.0MB");
});

test("assembles split characters per pipe and retains the original raw byte order in the spool", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	try {
		const output = new OutputAccumulator({ maxLines: 1, structuredMaxBytes: 200, tempDirectory: directory });
		const unicode = Buffer.from("漢");
		const chunks = [unicode.subarray(0, 1), Buffer.from("error!\n"), unicode.subarray(1), Buffer.from("\n")];
		for (const [i, chunk] of chunks.entries()) await output.append(chunk, i === 1 ? "stderr" : "stdout");
		await output.finish();
		const snapshot = output.snapshot();
		expect(snapshot.truncation).toMatchObject({ content: "漢", truncated: true, totalLines: 2 });
		expect(output.readFullOutput()).toEqual({ content: "error!\n漢\n", truncated: false });
		if (snapshot.fullOutputFile?.kind !== "saved") throw new Error("Missing output spool");
		expect(await readFile(snapshot.fullOutputFile.path)).toEqual(Buffer.concat(chunks));
		if (process.platform !== "win32") expect((await stat(snapshot.fullOutputFile.path)).mode & 0o777).toBe(0o600);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

test("spools huge output with pipe back-pressure and retains a bounded preview", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	const completed = join(directory, "completed");
	const bytes = 8 * 1024 * 1024;
	const child = spawnOwned(
		process.execPath,
		[
			"-e",
			`
		process.stdout.write(Buffer.alloc(${bytes}, 120), () => {
			process.stdout.write('\\nfinished\\n');
			require('node:fs').writeFileSync(process.argv[1], '');
		});`,
			completed,
		],
		{ cwd: directory, timeoutMs: 10000 },
	);
	const output = new OutputAccumulator({ maxBytes: 64, structuredMaxBytes: 1024, tempDirectory: directory });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const recording = consumeOutput(child, async (data, stream) => {
		started.resolve();
		await release.promise;
		await output.append(data, stream);
	});
	try {
		await started.promise;
		await delay(100);
		await expect(access(completed)).rejects.toMatchObject({ code: "ENOENT" });
		release.resolve();
		await recording;
		expect(await child.done).toEqual({ kind: "exited", code: 0, drained: true });
		await output.finish();
		const snapshot = output.snapshot();
		expect(snapshot.content).toBe("finished");
		expect(snapshot.truncation.totalBytes).toBe(bytes + 10);
		expect(output.readFullOutput()).toMatchObject({
			truncated: true,
			content: expect.stringMatching(/^x+\n\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n\nx+\nfinished\n$/),
		});
		if (snapshot.fullOutputFile?.kind !== "saved") throw new Error("Missing output spool");
		expect((await stat(snapshot.fullOutputFile.path)).size).toBe(bytes + 10);
	} finally {
		release.resolve();
		await child.kill();
		await recording;
		await rm(directory, { recursive: true, force: true });
	}
});

test("stops writing the output file at its limit, says so and keeps the tail", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	try {
		const output = new OutputAccumulator({ maxLines: 2, tempDirectory: directory, maxFileBytes: 1000 });
		for (let index = 0; index < 100; index++) await output.append(Buffer.from(`line ${index} ${"x".repeat(50)}\n`));
		await output.finish();
		const { content, fullOutputFile } = output.snapshot();
		expect(content).toContain("line 99");
		if (fullOutputFile?.kind !== "saved") throw new Error("Missing output file");
		expect(fullOutputFile.error).toBe("Only the first 1000B of the output were saved");
		const saved = await readFile(fullOutputFile.path, "utf8");
		expect(saved.startsWith("line 0 ")).toBe(true);
		expect(saved.length).toBeLessThan(1100);
		expect(saved).toMatch(/\n\[Only the first 1000B of the output were saved\.\]\n$/);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

test("reports an exclusive spooling failure and retains the tail", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	try {
		const output = new OutputAccumulator({ maxLines: 1, tempDirectory: join(directory, "missing") });
		await output.append(Buffer.from("one\ntwo"));
		await output.finish();
		expect(output.snapshot()).toMatchObject({ content: "two", fullOutputFile: { kind: "failed" } });
		expect(await readdir(directory)).toEqual([]);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

test("removes a partial spool if a legacy producer outruns the bounded write queue", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	try {
		const output = new OutputAccumulator({ maxBytes: 10, tempDirectory: directory });
		const chunk = Buffer.alloc(65536, 120);
		for (let count = 0; count < 40; count++) void output.append(chunk);
		await output.append(Buffer.from("\nlast\n"));
		await output.finish();
		expect(output.snapshot()).toMatchObject({
			content: "last",
			fullOutputFile: { kind: "failed", error: expect.stringContaining("write queue") },
		});
		expect(await readdir(directory)).toEqual([]);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

test("retains the same tail as truncateTail when the first retained bytes are from a long line", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nal-output-test-"));
	try {
		const cases = [
			`heading ${" ".repeat(300)}\n\n`,
			`${" ".repeat(300)}\n\n`,
			`${"é".repeat(300)}\n\n`,
			"\n".repeat(300),
			`${"a".repeat(80)}\n\n\nend\n`,
		];
		for (const content of cases) {
			const options = { maxBytes: 10, maxLines: 5 };
			const output = new OutputAccumulator({ ...options, tempDirectory: directory });
			await output.append(Buffer.from(content));
			await output.finish();
			expect(output.snapshot().truncation).toEqual(truncateTail(content, options));
		}
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

test("measures the structured allowance in raw bytes even when invalid UTF-8 expands during decoding", async () => {
	const chunk = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]);
	const within = new OutputAccumulator({ structuredMaxBytes: 5 });
	await within.append(chunk);
	await within.finish();
	expect(within.readFullOutput()).toEqual({ content: "�����", truncated: false });

	const clipped = new OutputAccumulator({ structuredMaxBytes: 4 });
	await clipped.append(chunk);
	await clipped.finish();
	expect(clipped.readFullOutput()).toEqual({ content: "��\n\n[... 1 bytes omitted ...]\n\n��", truncated: true });
});
