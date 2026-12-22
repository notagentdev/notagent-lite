import { expect, it } from "vitest";
import { frame } from "./helpers.ts";
import { harness, renderAlone, textResult, tool } from "./transcript-helpers.ts";

const header = "Script completed\nWall time 0.3 seconds\nOutput:\n";
const code = 'const result = await tools.read({ path: "note.txt" });\nreturn result;';
const calls = [
	{ id: "call-1/1", name: "models.classify", args: "demo/score", status: "ok", durationMs: 12, cost: 0.001 },
	{ id: "call-1/2", name: "models.classify", args: "demo/score", status: "error", durationMs: 8, cost: 0.002 },
];

it("highlights the script and shows nested statuses, costs, output, and total time", () => {
	const item = tool(
		"codemode",
		{ code },
		{
			status: "success",
			durationMs: 310,
			result: textResult(`${header}\nhello world`, false, { calls }),
		},
	);
	const rendered = renderAlone(item, 90);
	const lines = frame(rendered).join("\n");
	expect(lines).toContain(code.split("\n")[0]);
	expect(rendered.some((line) => line.includes("\x1b[") && line.includes("const"))).toBe(true);
	expect(lines).toContain("✓ models.classify demo/score 12ms $0.0010");
	expect(lines).toContain("✗ models.classify demo/score 8ms $0.0020");
	expect(lines).toContain("Model calls: $0.0030");
	expect(lines).toContain("hello world");
	expect(lines).toContain("Took 310ms");
	expect(lines).not.toContain("Script completed");
});

it("shows rejected options and previews wrapped output and its saved path", () => {
	const failure = tool(
		"codemode",
		{ code },
		{
			status: "error",
			result: textResult("Invalid options", true),
		},
	);
	expect(frame(renderAlone(failure, 90)).join("\n")).toContain("Invalid options");
	const output = tool(
		"codemode",
		{ code: "return data;" },
		{
			status: "success",
			result: textResult(`${header}\n${"a".repeat(400)} LAST LINE`, false, { fullOutputPath: "/tmp/output.txt" }),
		},
	);
	const collapsed = frame(renderAlone(output, 44)).join("\n");
	expect(collapsed).toContain("ctrl+o to expand");
	expect(collapsed).toContain("Full output: /tmp/output.txt");
	expect(collapsed).not.toContain("LAST LINE");
	expect(frame(renderAlone(output, 44, { expanded: true })).join("\n")).toContain("LAST LINE");
});

it("renders the elapsed clock as the running dot advances", () => {
	const { transcript, clock } = harness();
	transcript.upsert(tool("codemode", { code }, { status: "running", startedAt: 0, partial: true }));
	clock.now = 1400;
	expect(frame(transcript.render(90)).join("\n")).toContain("Elapsed 1s");
	clock.now = 2400;
	clock.blinkOn = false;
	expect(frame(transcript.render(90)).join("\n")).toContain("Elapsed 2s");
});

it("lists the files that a nested shell command changed under its call", () => {
	const fileChanges = { files: [{ path: "/work/a.ts", status: "modified", added: 2, removed: 0, diff: "+1 x\n+2 y" }] };
	const nested = [{ id: "call-1/1", name: "bash", args: "{}", status: "ok", fileChanges }];
	const item = tool("codemode", { code }, { status: "success", result: textResult(header, false, { calls: nested }) });
	const lines = frame(renderAlone(item, 90));
	const call = lines.findIndex((line) => line.includes("✓ bash"));
	expect(lines[call + 1]).toBe("    Updated a.ts +2");
	expect(frame(renderAlone(item, 90, { expanded: true })).join("\n")).toContain("    +1 x");
});
