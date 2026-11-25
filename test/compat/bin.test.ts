import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const bin = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

it("loads a pi extension in the notagent-lite binary and streams its delegated read result", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "nal-entry-bin-"));
	try {
		const file = join(cwd, "fixture.ts");
		const faux = import.meta.resolve("@earendil-works/pi-ai");
		await writeFile(join(cwd, "message.txt"), "content from the extension tool\n");
		await writeFile(
			file,
			`import { createReadTool, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type as CompatType } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(faux)};
export default function (pi: ExtensionAPI) {
	if (CompatType !== Type) throw new Error("TypeBox identity differs");
	const provider = fauxProvider({ provider: "entry-test", models: [{ id: "test" }] });
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read_fixture", { path: "message.txt" }, { id: "fixture-read" })),
		fauxAssistantMessage("Read complete"),
	]);
	pi.registerProvider(provider.provider);
	const read = createReadTool(process.cwd());
	pi.registerTool(defineTool({
		...read,
		name: "read_fixture",
		parameters: Type.Object({ path: Type.String() }),
		execute: (id, params, signal, update, ctx) => read.execute(id, params, signal, update, ctx),
		renderCall: () => new Text("read fixture"),
	}));
}
`,
		);
		const child = promisify(execFile)(
			process.execPath,
			[
				bin,
				"--mode",
				"json",
				"--no-session",
				"--no-extensions",
				"-e",
				file,
				"--provider",
				"entry-test",
				"--model",
				"test",
				"go",
			],
			{ cwd, env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: join(cwd, "agent") }, timeout: 15_000 },
		);
		child.child.stdin?.end();
		const { stdout, stderr } = await child;
		expect(stderr).toBe("");
		const events: unknown[] = stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "message_end",
				message: expect.objectContaining({
					role: "toolResult",
					toolCallId: "fixture-read",
					content: [{ type: "text", text: expect.stringContaining("content from the extension tool") }],
				}),
			}),
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}, 20_000);
