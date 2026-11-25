import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import { executeCodemode } from "../../src/codemode/execute.ts";

function run(code: string) {
	return executeCodemode("limits", { code }, undefined, undefined, undefined);
}

it("bounds QuickJS memory without draining the host process", async () => {
	const result = await run(`
		let values = [];
		try {
			while (true) values.push("x".repeat(1 << 20) + values.length);
		} catch (error) {
			const count = values.length;
			values = null;
			return { count, error: String(error) };
		}
	`);
	expect(result.isError).toBeUndefined();
	const block = result.content.at(-1);
	if (block?.type !== "text") throw new Error("Missing script result");
	const parsed: unknown = JSON.parse(block.text);
	expect(parsed).toMatchObject({ count: expect.any(Number), error: expect.stringContaining("out of memory") });
	if (typeof parsed !== "object" || parsed === null || !("count" in parsed)) throw new Error("Missing count");
	expect(parsed.count).toBeLessThan(512);
});

it("formats the full item allowance and rejects the next output item", async () => {
	const within = await run('for (let i = 0; i < 100000; i++) text("");');
	const excess = await run('for (let i = 0; i <= 100000; i++) text("");');
	try {
		expect(within.isError).toBeUndefined();
		expect(within.content.at(-1)).toMatchObject({ text: expect.stringContaining("==> text 100000/100000 <==") });
		expect(excess.isError).toBe(true);
		expect(excess.content.at(-1)).toMatchObject({ text: expect.stringContaining("output exceeded the limit") });
	} finally {
		for (const result of [within, excess]) {
			if (result.details.fullOutputPath) await rm(result.details.fullOutputPath, { force: true });
		}
	}
});

it("executes without a session, returns through exit, and starts each call with an empty store", async () => {
	const first = await run('store("ephemeral", 12); text(load("ephemeral")); exit(); text("unreachable");');
	const second = await run('return [load("ephemeral") === undefined, ALL_TOOLS.length]');
	expect(first.content.at(-1)).toEqual({ type: "text", text: "12" });
	expect(second.content.at(-1)).toEqual({ type: "text", text: "[true,0]" });
});
