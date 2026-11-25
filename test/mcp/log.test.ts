import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { createMcpLog } from "../../src/mcp/log.ts";
import { tempMcpDir } from "./fixture.ts";

it("keeps lines written before the log was closed and writes nothing afterwards", async () => {
	const log = createMcpLog(await tempMcpDir());
	const errors: unknown[] = [];
	log.write("server", "before", { message: "kept" }, (error) => errors.push(error));
	await log.settled();
	log.close();
	log.write("server", "after", { message: "dropped" }, (error) => errors.push(error));
	await log.settled();
	const lines = (await readFile(log.path, "utf8")).trim().split("\n");
	expect(lines).toHaveLength(1);
	expect(JSON.parse(lines[0] ?? "")).toMatchObject({ server: "server", event: "before", message: "kept" });
	expect(errors).toEqual([]);
});

it("drops queued lines that had not started when the log was closed", async () => {
	const log = createMcpLog(await tempMcpDir());
	const errors: unknown[] = [];
	log.write("server", "first", { message: "queued" }, (error) => errors.push(error));
	log.write("server", "second", { message: "queued" }, (error) => errors.push(error));
	log.close();
	await log.settled();
	await expect(readFile(log.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	expect(errors).toEqual([]);
});
