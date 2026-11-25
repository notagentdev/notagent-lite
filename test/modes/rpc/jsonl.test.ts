import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { attachJsonlReader } from "../../../src/modes/rpc/jsonl.ts";

function reader(limit?: number) {
	const input = new PassThrough();
	const handlers = { line: vi.fn(), oversized: vi.fn(), end: vi.fn(), error: vi.fn() };
	const detach = attachJsonlReader(input, handlers, limit);
	return { input, ...handlers, detach };
}

it("decodes UTF-8 split at arbitrary bytes and preserves Unicode separators in JSON", async () => {
	const { input, line, end, error } = reader();
	const frame = '{"text":"🙂\u2028x\u2029"}';
	for (const byte of Buffer.from(`${frame}\r\n\n{"next":true}`)) input.write(Buffer.from([byte]));
	input.end();
	await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
	expect(line.mock.calls).toEqual([[frame], ['{"next":true}']]);
	expect(error).not.toHaveBeenCalled();
});

it("rejects an oversized line once, discards its tail, and starts fresh after LF", async () => {
	const { input, line, oversized, end } = reader(4);
	input.write(Buffer.from("🙂"));
	input.write("xignored\n1234\nABCDE\n");
	input.end("ok");
	await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
	expect(oversized).toHaveBeenCalledTimes(2);
	expect(line.mock.calls).toEqual([["1234"], ["ok"]]);
});

it("reports an input error and detaches", async () => {
	const { input, line, error, end } = reader();
	input.write("unfinished");
	const broken = new Error("broken");
	input.destroy(broken);
	await vi.waitFor(() => expect(error).toHaveBeenCalledWith(broken));
	expect(line).not.toHaveBeenCalled();
	expect(end).not.toHaveBeenCalled();
	expect(input.listenerCount("data")).toBe(0);
});
