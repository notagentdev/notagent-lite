import { expect, it } from "vitest";
import { encodeResponse } from "../../../src/modes/rpc/encode.ts";

it("counts escaped UTF-8 bytes and preserves surrogate pairs across encoding chunks", () => {
	const data = { text: `${"a".repeat(4_095)}🙂\u0000\n`, ignored: undefined };
	const expected = `${JSON.stringify(data)}\n`;
	const bytes = Buffer.byteLength(expected);
	expect(encodeResponse(data, bytes)).toBe(expected);
	expect(encodeResponse(data, bytes - 1)).toBeUndefined();
});

it("encodes deep session trees without growing the JavaScript call stack", () => {
	let node = {};
	for (let index = 0; index < 8_000; index++) node = { children: [node] };
	const frame = encodeResponse(node);
	expect(frame).toHaveLength(8_000 * '{"children":[]}'.length + 3);
});
