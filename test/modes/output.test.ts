import { Writable } from "node:stream";
import { expect, it } from "vitest";
import { createOutputChannel } from "../../src/modes/output.ts";
import { capture } from "../cli/fixture.ts";

it("reserves stdout, keeps frames ordered, and resolves each write only after flushing it", async () => {
	const stdout = capture(10);
	const stderr = capture(10);
	const originalStdout = process.stdout.write;
	const originalInjected = stdout.stream.write;
	const output = createOutputChannel(stdout.stream, stderr.stream);
	try {
		const first = output.write("one\n");
		const second = output.write("two\n");
		console.log("extension log");
		stdout.stream.write(Buffer.from("stray bytes\n"));
		expect(stdout.text()).toBe("");
		await first;
		expect(stdout.text()).toBe("one\n");
		await second;
	} finally {
		await output.close();
	}
	expect(stdout.text()).toBe("one\ntwo\n");
	expect(stderr.text()).toBe("extension log\nstray bytes\n");
	expect(process.stdout.write).toBe(originalStdout);
	expect(stdout.stream.write).toBe(originalInjected);
});

it("bounds a stalled drain and restores normal stdout writes", async () => {
	const stderr = capture();
	const stalled = new Writable({
		write() {
			/* The destination never calls back. */
		},
	});
	const original = stalled.write;
	const output = createOutputChannel(stalled, stderr.stream, { drainTimeoutMs: 10 });
	const frame = expect(output.write("frame")).rejects.toThrow("Timed out draining output");
	await expect(output.close()).rejects.toThrow("Timed out draining output");
	await frame;
	expect(stalled.write).toBe(original);
	stalled.destroy();
});

it("rejects excessive queued bytes and notifies the caller once", async () => {
	const stdout = capture(15);
	const stderr = capture();
	const failures: Error[] = [];
	const output = createOutputChannel(stdout.stream, stderr.stream, {
		maxPendingBytes: 5,
		onError: (error) => {
			failures.push(error);
		},
	});
	const first = output.write("1234");
	await expect(output.write("56")).rejects.toThrow("5-byte pending output limit");
	await expect(first).rejects.toThrow("5-byte pending output limit");
	await expect(output.close()).rejects.toThrow("5-byte pending output limit");
	expect(failures).toHaveLength(1);
});

it("handles a destination write error without an unhandled stream error", async () => {
	const stderr = capture();
	const broken = new Writable({
		write(chunk: Buffer | string, encoding, callback) {
			callback(
				new Error(
					`Failed to write ${Buffer.isBuffer(chunk) ? chunk.toString("utf8") : Buffer.from(chunk, encoding).toString("utf8")}`,
				),
			);
		},
	});
	const output = createOutputChannel(broken, stderr.stream);
	await expect(output.write("frame")).rejects.toThrow("Could not write stdout: Failed to write frame");
	await expect(output.close()).rejects.toThrow("Failed to write frame");
});
