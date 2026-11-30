import { readFile, rm } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { compactShellText } from "../../src/tools/output/shell-preview.ts";
import { fixture, required, text } from "../core/fixture.ts";

it("preserves terminal boundaries and the raw failed command log in the next model request", async () => {
	const command = `console.log('HEAD'); for(let i=0;i<500;i++) console.log('row '+i+' a fairly wide row'); console.log('TAIL'); process.exitCode=2;`;
	const { runtime, payloads } = await fixture(
		[fauxAssistantMessage(fauxToolCall("bash", { command })), fauxAssistantMessage("done")],
		{ payload: true, settings: { experimental: { shellPreview: true } } },
	);
	await runtime.prompt("Investigate");
	const result = required(payloads[1]?.find((m) => m.role === "toolResult"));
	const shown = text(result);
	expect(shown).toContain("HEAD");
	expect(shown).toContain("TAIL");
	expect(shown).toContain("code 2");
	expect(shown).not.toContain("row 249 ");
	const path = required(/Full output: (.+)\]/.exec(shown)?.[1]);
	try {
		expect(await readFile(path, "utf8")).toContain("row 249 a fairly wide row");
	} finally {
		await rm(path);
	}
});

it("collapses terminal progress, colors and repeated lines in a bounded preview", () => {
	expect(compactShellText("a\rb\r\n\u001b[31mx\u001b[0m\nx\nx\nz", 96)).toBe(
		"b\nx\n[previous line repeated 2 more times]\nz",
	);
	expect(compactShellText("1\n2\n3\n4\n5", 3)).toBe("1\n[... lines omitted ...]\n5");
});
