import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import codemode from "../../src/codemode/index.ts";
import { fixture, required } from "../core/fixture.ts";

it("includes a file written only by a script in compaction evidence", async () => {
	const { runtime, session, cwd } = await fixture(
		[
			fauxAssistantMessage(fauxToolCall("codemode", { code: 'await tools.write({path:"script.txt", content:"x"})' })),
			fauxAssistantMessage("wrote the file"),
			fauxAssistantMessage("more recent work"),
			fauxAssistantMessage("summary"),
		],
		{ activeTools: ["codemode", "write"], extensions: [codemode], settings: { compaction: { keepRecentTokens: 1 } } },
	);
	await runtime.prompt("write a file");
	await runtime.prompt("do more work");
	expect(await readFile(join(cwd, "script.txt"), "utf8")).toBe("x");
	await runtime.compact();
	const entry = required(session.getBranch().findLast((item) => item.type === "compaction"));
	expect(entry.details).toMatchObject({ modifiedFiles: ["script.txt"] });
});
